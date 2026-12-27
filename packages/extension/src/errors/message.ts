/**
 * CONTRACTS §26.3: what the text of an error says about the response behind it. Pure. Every pattern is linear or bounded: the text
 * comes from the app (≤ 2 000 chars). Texts: Dart SDK 3.14, dio 5, http 1, json_annotation 4.
 */

export type JsonType = 'Null' | 'String' | 'int' | 'double' | 'bool' | 'List' | 'Map';

/** What a FormatException shows of its source (Dart cuts it to 78 characters around the place). */
export interface FormatQuote {
  /** One line of the source, without the "..." of a cut. Empty = the source had nothing there. */
  text: string;
  cutBefore: boolean;
  cutAfter: boolean;
  /** 1-based place, when the source was read character by character (`jsonDecode`, `int.parse`). */
  line?: number;
  character?: number;
}

export interface ErrorFacts {
  /** `type 'int' is not a subtype of type 'String'`: only when the value can come from JSON. */
  type?: { actual: JsonType; expected: string };
  /** `json['x']` on a List: the key is what has the wrong type, not a value. */
  listIndexed?: true;
  /** A null check, or a member called on null. */
  isNull?: true;
  /** `first`, `single`, `[0]`… of an empty list. */
  empty?: true;
  /** The key of the JSON object, when the error names it itself (json_serializable with `checked`). */
  key?: string;
  /** With `key`: the object has no such key (null doesn't count). */
  requiredKey?: true;
  /** `DateTime.parse` refused the value. */
  badDate?: true;
  /** The value the error shows, whole: an unknown enum value, a number that isn't one. */
  value?: string;
  quote?: FormatQuote;
  /** `jsonDecode` of the bytes (Dio's default) shows no text, only that it ended too early: after this many bytes. */
  endsAt?: number;
  /** `sure`: next to the word status or HTTP, or with its reason phrase. */
  status?: { code: number; sure: boolean };
  uri?: string;
  /** `address = …, port = …` or the host of a failed lookup. */
  host?: { name: string; port?: number };
  /** The app gave up after this long. */
  timeoutMs?: number;
}

const MAPS = /^(?:Map|(?:Internal)?Linked(?:Hash)?Map|JsonMap|IdentityMap|Js(?:Identity)?LinkedHashMap)$/;
const LISTS = /^(?:List|GrowableList|JSArray)$/;

/** The JSON type behind a Dart runtime type: `_Map<String, dynamic>` → `Map`; undefined for what JSON can't hold. */
export function jsonType(dart: string): JsonType | undefined {
  const lt = dart.indexOf('<');
  const t = (lt < 0 ? dart : dart.slice(0, lt)).replace(/^_+/, '');
  switch (t) {
    case 'Null': case 'JSNull': return 'Null';
    case 'String': case 'JSString': return 'String';
    case 'int': case 'JSInt': return 'int';
    case 'double': case 'JSNumNotInt': return 'double';
    case 'bool': case 'JSBool': return 'bool';
    default: return MAPS.test(t) ? 'Map' : LISTS.test(t) ? 'List' : undefined;
  }
}

const REASONS =
  'bad request|unauthori[sz]ed|payment required|forbidden|not found|method not allowed|not acceptable|request timeout|conflict|gone|payload too large|unsupported media type|unprocessable|too many requests|internal server error|not implemented|bad gateway|service unavailable|gateway time-?out';
const STATUS_SURE = [
  /\bstatus(?:[ _-]?code)?(?: of)?["']? ?[:=(]{0,2} ?(?:is )?([45]\d\d)\b/i,
  /\bHTTP(?:\/\d(?:\.\d)?|Exception)?(?: (?:error|status|exception|code|response|request failed))? ?[:=(#]{0,2} ?([45]\d\d)\b/i,
  new RegExp(`\\b([45]\\d\\d)\\b["')]? ?[:,(-]{0,2} ?(?:${REASONS})\\b`, 'i'),
];
const STATUS_MAYBE = /\b(?:\w{0,40}(?:error|exception|failed|failure)|code|response)["']? ?[:=(]{0,2} ?([45]\d\d)\b/i;

/** "FormatException: Unexpected character (at line 2, character 7)" and the line after it. */
const FORMAT = /FormatException(?:: ([^\n]{0,300}))?(?:\n([^\n]*))?/;
const FORMAT_PLACE = / \(at (?:line (\d{1,9}), )?character (\d{1,9})\)$/;
const SHOWN = /Invalid argument(?:\(s\)| \([^)\n]{1,60}\))?: (?:`([^`\n]{1,200})` is not one of the supported values|No enum value with that name: "([^"\n]{1,200})")/;

/** A Map's `map` / `forEach` was given a function for the items of a List. */
const FOR_MAP = /^\(String, dynamic\) => /;

/** `message` as the console or the structured event gave it, cleaned. */
export function readMessage(message: string): ErrorFacts {
  const facts: ErrorFacts = {};
  const flat = message.replace(/\s+/g, ' '); // the framework's text is wrapped at 100 columns

  // Flutter's and json_annotation's own words around the error
  const named = /There is a problem with "([^"]{1,200})"\./.exec(flat)?.[1];
  const required = /Required keys are missing: ([^\s,]{1,200}?)[,.]? /.exec(`${flat} `)?.[1];
  const disallowed = /These keys had `null` values, which is not allowed: \[([^\],]{1,200})/.exec(flat)?.[1];
  const key = named ?? required ?? disallowed;
  if (key !== undefined) facts.key = key;
  if (required !== undefined) facts.requiredKey = true;

  const cast = /type '([^']{1,300})' is not a subtype of type '([^']{1,300})'(?: of '([^']{1,60})')?/.exec(flat);
  const on = /NoSuchMethodError: (?:The \w+(?: or \w+)? '[^']{1,100}' was called on (null)|Class '([^']{1,300})' has no instance)/.exec(flat);
  if (cast) {
    const actual = jsonType(cast[1]);
    if (cast[3] === 'index' && actual === 'String' && cast[2] === 'int') facts.listIndexed = true;
    // `json['items'].map((e) => …)` with a Map there, `json['price'] + 1` with a String: Dart names the argument, not the value
    else if ((cast[3] === 'transform' || cast[3] === 'action') && cast[1].startsWith('(') && FOR_MAP.test(cast[2])) facts.type = { actual: 'Map', expected: 'List' };
    else if (cast[3] === 'other' && cast[2] === 'String' && (actual === 'int' || actual === 'double')) facts.type = { actual: 'String', expected: 'num' };
    else if (actual) facts.type = { actual, expected: cast[2] };
  } else if (on) {
    const actual = on[1] ? 'Null' : jsonType(on[2]);
    if (actual === 'Null') facts.isNull = true;
    else if (actual) facts.type = { actual, expected: '' };
  } else if (flat.includes('Null check operator used on a null value') || flat.includes('Unexpected null value') || disallowed !== undefined || (named !== undefined && flat.includes('A value must be provided. Supported values:'))) {
    facts.isNull = true;
  } else if (/Bad state: No element|Valid value range is empty|no indices are valid/.test(flat)) {
    facts.empty = true;
  }

  const shown = SHOWN.exec(flat) ?? /There is a problem with [^`]{1,220}(?:`([^`]{1,200})` is not one of the supported values)/.exec(flat);
  if (shown) facts.value = shown[1] ?? shown[2];
  if (flat.includes('Invalid date format')) facts.badDate = true;
  const quote = readQuote(message);
  if (quote) {
    // Not a place in a longer text but one value: what `DateTime.parse` / `double.parse` / `int.parse` were given.
    if (facts.badDate || /Invalid (?:double|radix-\d+ number|number)/.test(flat)) {
      if (quote.text && !quote.cutBefore) facts.value = quote.text;
      if (quote.cutAfter) delete facts.value;
    } else {
      facts.quote = quote;
    }
  }
  const ends = /FormatException: Unexpected end of input \(at offset (\d{1,9})\)/.exec(flat)?.[1];
  if (ends) facts.endsAt = Number(ends);

  for (const re of STATUS_SURE) {
    const code = re.exec(flat)?.[1];
    if (code && !facts.status) facts.status = { code: Number(code), sure: true };
  }
  const maybe = facts.status ? undefined : STATUS_MAYBE.exec(flat)?.[1];
  if (maybe) facts.status = { code: Number(maybe), sure: false };

  const uri = /\buri ?= ?(\S{1,1900})/.exec(flat)?.[1]?.replace(/[),.;'"]{1,10}$/, '');
  if (uri && uri.includes('://')) facts.uri = uri;
  const socket = /address = ([^,\s]{1,255}), port = (\d{1,5})\b/.exec(flat);
  const lookup = /Failed host lookup: '([^'\s]{1,255})'/.exec(flat)?.[1];
  if (lookup) facts.host = { name: lookup.toLowerCase() };
  else if (socket) facts.host = { name: socket[1].toLowerCase(), port: Number(socket[2]) };

  const gaveUp = /(?:TimeoutException after|took longer than) (\d{1,4}):([0-5]?\d):([0-5]?\d(?:\.\d{1,6})?)/.exec(flat);
  if (gaveUp) facts.timeoutMs = Math.round((Number(gaveUp[1]) * 3600 + Number(gaveUp[2]) * 60 + Number(gaveUp[3])) * 1000);
  return facts;
}

function readQuote(message: string): FormatQuote | undefined {
  const m = FORMAT.exec(message);
  if (!m) return undefined;
  const place = FORMAT_PLACE.exec(m[1] ?? '');
  if (m[2] === undefined) return place ? { text: '', cutBefore: false, cutAfter: false, line: Number(place[1] ?? 1), character: Number(place[2]) } : undefined;
  let text = m[2];
  if (!place && !text.trim()) return undefined;
  const cutBefore = place !== null && Number(place[2]) > 40 && text.startsWith('...');
  const cutAfter = text.length >= 75 && text.endsWith('...');
  text = text.slice(cutBefore ? 3 : 0, cutAfter ? -3 : undefined);
  if (place && text.trim() === '^') text = ''; // nothing on that line, and the mark right under it
  return { text, cutBefore, cutAfter, ...(place ? { line: Number(place[1] ?? 1), character: Number(place[2]) } : {}) };
}

// ------------------------------------------------------------------ for agents: nothing of a response

const HIDDEN = '[response text]';
/** The words of the SDK's own FormatExceptions; any other text there may be the source, or the app's sentence about it. */
const FORMAT_WORDS =
  /^: (?:Unexpected (?:character|end of input|extension byte)|Invalid (?:date format|double|boolean|number|radix-\d{1,2} number|character|UTF-8 byte|length, must be multiple of four|encoding before padding|unicode escape)|Missing (?:extension byte|expected digit|padding character)|Unterminated string|Unrecognized string escape|Control character in string|Unfinished UTF-8 octet sequence)(?= ?\(at |\n|$)/;
const FORMAT_AT = /^ ?\(at (?:line \d{1,9}, )?(?:character|offset|position) \d{1,9}\)/;
/** What may stand before `FormatException`: names of error types and json_annotation's sentences. */
const BEFORE_FORMAT = [
  /^[\w$.]{0,80}(?:Exception|Error)?(?: \[[a-z ]{1,40}\])?:?(?: null)?$/,
  /^(?:Unhandled Exception|Error|Exception): [\w$.]{0,80}$/,
  /^Could not create `[\w$<>, ?]{1,100}`\.$/,
  /^There is a problem with "[\w$.-]{1,100}"\.$/,
];
const NOT_SUPPORTED = /` is not one of the supported values/g;
/** The start of JSON, of a Dart map or of a page: `throw Exception(response.body)`. */
const DOCUMENT = /[{[]\s*["{[]|\{[\w$-]{1,100}: |<(?:!doctype|html|\?xml)/i;

/**
 * `message` without what it may quote of a response (CONTRACTS §26.12), for readers who must not see bodies. It rather hides too much:
 * after a FormatException only the SDK's own words and the place are kept. A sentence the app wrote itself, with a value in it,
 * can't be told from any other; a link with `quote` evidence says that the message holds text of that response.
 */
export function hideQuotedText(message: string, by = HIDDEN): string {
  const format = message.indexOf('FormatException');
  if (format >= 0) return hideFormat(message, format, by);
  let out = hideReceiver(message, by);

  // "`gold` is not one of the supported values: silver": the value may have backticks and line breaks, so up to the last such sentence.
  let end = -1;
  for (const m of out.matchAll(NOT_SUPPORTED)) end = m.index;
  if (end >= 0) {
    const open = /(?:^|: |\n)`/.exec(out);
    const from = open && open.index < end ? open.index + open[0].length - 1 : 0;
    out = `${out.slice(0, from)}${by}${out.slice(end + 1)}`;
  }
  // `ArgumentError.value`: "Invalid argument (name): what: value"; with "(s)" there is no value, only a sentence.
  const arg = /Invalid argument(?!\(s\))(?: \([\w$.]{1,60}\))?(?:: |(?= ))/.exec(out);
  if (arg && !out.startsWith(by, arg.index + arg[0].length)) {
    const from = arg.index + arg[0].length;
    const words = 'No enum value with that name: ';
    out = `${out.slice(0, from)}${out.startsWith(words, from) ? `${words}"${by}"` : by}`;
  }
  const sentence = out.indexOf('Invalid argument(s): ');
  if (sentence >= 0) out = out.slice(0, sentence) + hideStrings(out.slice(sentence), by);
  const doc = DOCUMENT.exec(out);
  if (doc) out = `${out.slice(0, doc.index)}${by}`;
  // json_annotation: these keys are the response's
  const keys = out.indexOf('Unrecognized keys: [');
  if (keys >= 0) {
    const close = out.lastIndexOf(']; supported keys');
    out = `${out.slice(0, keys)}Unrecognized keys: [${by}${close > keys ? out.slice(close) : ']'}`;
  }
  return out;
}

function hideFormat(message: string, at: number, by: string): string {
  let name = at;
  while (name > 0 && /[\w$]/.test(message[name - 1])) name--; // MyFormatException
  const before = message
    .slice(0, name)
    .split('\n')
    .map((l) => (!l.trim() || BEFORE_FORMAT.some((re) => re.test(l.trim())) ? l : `${by} `))
    .join('\n');
  const rest = message.slice(at + 'FormatException'.length);
  const words = FORMAT_WORDS.exec(rest)?.[0] ?? '';
  const place = words ? (FORMAT_AT.exec(rest.slice(words.length))?.[0] ?? '') : '';
  const left = rest.slice(words.length + place.length);
  const hidden = !left.trim() || left.trim() === ':' ? '' : words ? `\n${by}` : `: ${by}`;
  return `${before}${message.slice(name, at)}FormatException${words}${place}${hidden}`;
}

/** NoSuchMethodError: what the member was called on, and what with. Both may hold line breaks and the words around them. */
function hideReceiver(message: string, by: string): string {
  const label = 'Receiver: ';
  const r = message.startsWith(label) ? 0 : message.indexOf(`\n${label}`) + 1;
  if (!r && !message.startsWith(label)) return message;
  const from = r + label.length;
  const tried = message.lastIndexOf('\nTried calling: ');
  const receiver = message.slice(from, tried >= from ? tried : undefined);
  const plain = /^(?:null|Instance of '[\w$<>, ?]{1,200}'|Closure: [\w$<>, ?()=]{1,200})\s*$/.test(receiver);
  let out = message.slice(0, from) + (plain ? receiver : by);
  if (tried >= from) {
    const call = message.slice(tried + '\nTried calling: '.length);
    const member = /^(?:[A-Za-z_$][\w$]{0,100}|\[\]=?|[-+*/%~<>=&|^]{1,3})/.exec(call)?.[0] ?? '';
    const args = call.slice(member.length).trimEnd();
    out += `\nTried calling: ${member}${!args || args === '()' ? args : args[0] === '(' ? `(${by})` : by}`;
  }
  return out;
}

/** Everything from the first quotation mark to the last. */
function hideStrings(s: string, by: string): string {
  const from = s.search(/["'`]/);
  if (from < 0) return s;
  const to = Math.max(s.lastIndexOf('"'), s.lastIndexOf("'"), s.lastIndexOf('`'));
  return `${s.slice(0, from)}${by}${s.slice(Math.max(to, from) + 1)}`;
}

/** Words for a part of a document; a key that isn't one may be an id, a token or somebody's name. */
const PART =
  /^(?:data|result|results|response|payload|body|content|contents|items?|list|rows?|records?|entries|entry|edges|nodes?|values?|users?|profiles?|accounts?|customers?|orders?|products?|carts?|articles?|posts?|comments?|messages?|address|addresses|meta|metadata|attributes|included|details?|info|children|parent|settings|errors?|page|pages|pagination)$/;

/**
 * The `path` of `value` evidence without keys that may be data (`sessions.<token>.name` → `*.*.name`). The last key is one that the
 * app's code reads; those above it come from the response alone, and only common words are kept.
 */
export function hidePathKeys(path: string): string {
  const parts = path.split('.');
  return parts
    .map((p, i) => {
      if (i === parts.length - 1) return p;
      const bracket = p.indexOf('[');
      const key = bracket < 0 ? p : p.slice(0, bracket);
      return `${!key || PART.test(key) ? key : '*'}${bracket < 0 ? '' : p.slice(bracket)}`;
    })
    .join('.');
}
