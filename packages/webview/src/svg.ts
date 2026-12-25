/**
 * CONTRACTS §25.2 / REVIEW-17 #1: may this SVG be drawn? A few hundred bytes can repeat themselves millions of times
 * (`<use>` of a group of `<use>` …, and the same with markers, masks, clip paths and patterns), which freezes the panel
 * for good. So the text is read once, what it refers to is followed, and the number of elements it adds up to is worked
 * out before anything is drawn. Whatever this reader doesn't understand is not drawn. Pure; linear in the text.
 */

/** Repeated elements one body may add up to (about a quarter of a second to draw). */
export const SVG_MAX_COPIES = 20_000;
/** A masked element is drawn on layers of its own: as slow as several others. */
const MASK_COST = 5;
const MAX_DEPTH = 400;
/** References that style sheets may add. */
const MAX_STYLED = 500_000;

const REPEATS = 'No preview: this SVG repeats its own parts so often that drawing it could freeze the panel.';
const UNCHECKED = 'No preview: this SVG can\'t be checked before it is drawn (it has entities, another SVG inside, or an unusual encoding).';
const BROKEN = 'No preview: this SVG is damaged or not complete.';

export interface SvgCheck { copies: number; problem?: string }

/** `prop` = the attribute or CSS property that refers to the element `id`. */
interface Ref { prop: string; id: string }
interface El {
  name: string;
  kids: El[];
  refs: Ref[];
  classes: string[];
  id?: string;
  /** Characters of its attributes (and CSS): never fewer than its vertices. */
  chars: number;
  size?: { elements: number; vertices: number } | 'open';
}

class Refused extends Error {}
const refuse = (why: string): never => { throw new Refused(why); };

const OPEN = /<([^ \t\r\n/>=<"'!?]+)/y;
const ATTR = /[ \t\r\n]+([^ \t\r\n=/><"']+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/y;
const END = /[ \t\r\n]*(\/?)>/y;
/** Without an internal subset (`[…]`), which could define entities. */
const DOCTYPE = /<!DOCTYPE[^<>[\]]*>/y;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0b\x0e-\x1f]/;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const SMIL = /^(?:set|animate|animateMotion|animateTransform|animateColor)$/;
/** An SVG in a data URL (the URL parser drops tabs and line breaks). */
const NESTED = /data:\s*image\/svg/i;

const local = (name: string): string => name.slice(name.indexOf(':') + 1);

function decode(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(/&([^;&]*);?/g, (_, name: string) => {
    const n = /^#x[0-9a-f]+$/i.test(name) ? parseInt(name.slice(2), 16) : /^#\d+$/.test(name) ? Number(name.slice(1)) : undefined;
    if (n !== undefined && n > 0 && n <= 0x10ffff) return String.fromCodePoint(n);
    return Object.hasOwn(NAMED, name) ? NAMED[name] : refuse(UNCHECKED);
  });
}

/** Every `#name` in a value (the URL parser drops tabs and line breaks). Whether an element has it is looked up later. */
function targets(value: string): string[] {
  if (!value.includes('#')) return [];
  return [...value.replace(/[\t\r\n]/g, '').matchAll(/#([^\s"'()#;,]+)/g)].map(([, id]) => {
    try { return decodeURIComponent(id); } catch { return id; }
  });
}

/** An id that a reference may spell differently, or that `targets` would cut short. */
const ODD_ID = /[^\x21-\x7e]|["'()#;,%\\]/;
const COLOUR = /^[0-9a-f]{3,8}$/i;

/** A bare `url(…)` with a quote or bracket in it is an error that ends in another place than it seems to. */
const BAD_URL = /url\([ \t\r\n]*[^ \t\r\n"')][^)"'(]*["'(]/i;

/**
 * CSS (without backslashes) as the browser splits it: no comments, and no bracket, comma or semicolon inside a string or
 * a bare `url(…)`, where they mean nothing.
 */
function plainCss(css: string): string {
  if (!/["']|\/\*|url/i.test(css)) return css;
  if (BAD_URL.test(css)) refuse(UNCHECKED);
  return css.replace(/\/\*[\s\S]*?(?:\*\/|$)|"[^"\n\r\f]*["\n\r\f]?|'[^'\n\r\f]*['\n\r\f]?|(?<![\w\-\u0080-\uffff])url\([^)"']*\)?/gi, (m) =>
    (m.startsWith('/*') ? ' ' : m.replace(/[{};,]/g, '_')));
}

/** `a: b; c: url(#d)`, from `plainCss`. */
function declarations(css: string): Ref[] {
  if (!css.includes('#')) return [];
  return css.split(';').flatMap((d) => {
    const colon = d.indexOf(':');
    return targets(d.slice(colon + 1)).map((id) => ({ prop: d.slice(0, Math.max(colon, 0)).trim().toLowerCase(), id }));
  });
}

function checkValue(value: string): void {
  // A backslash can spell any name in CSS.
  if (value.includes('\\') && value.includes('(')) refuse(UNCHECKED);
  if (value.includes(':') && NESTED.test(value.replace(/[\t\r\n]/g, ''))) refuse(UNCHECKED);
}

interface Rule { refs: Ref[]; chars: number }
interface Doc {
  all: El[];
  root?: El;
  /** One per <style>. */
  styles: string[];
  animated: string[];
  /** Something says `inherit` / has a marker, in any attribute or style sheet. */
  inherits: boolean;
  markers: boolean;
}

function read(text: string): Doc {
  if (CONTROLS.test(text)) refuse(UNCHECKED);
  const doc: Doc = { all: [], styles: [], animated: [], inherits: false, markers: false };
  const stack: El[] = [];
  const addText = (from: number, to: number, raw: boolean) => {
    const style = stack.length && local(stack[stack.length - 1].name) === 'style';
    if (style && to > from) doc.styles[doc.styles.length - 1] += raw ? text.slice(from, to) : decode(text.slice(from, to));
  };
  const after = (mark: string, from: number): number => {
    const at = text.indexOf(mark, from);
    return at === -1 ? refuse(BROKEN) : at + mark.length;
  };
  let p = 0;
  for (;;) {
    const lt = text.indexOf('<', p);
    addText(p, lt === -1 ? text.length : lt, false);
    if (lt === -1) break;
    if (text.startsWith('<!--', lt)) p = after('-->', lt + 4);
    else if (text.startsWith('<![CDATA[', lt)) { p = after(']]>', lt + 9); addText(lt + 9, p - 3, true); }
    else if (text.startsWith('<?', lt)) {
      if (/^<\?xml-stylesheet/i.test(text.slice(lt, lt + 20))) refuse(UNCHECKED);
      p = after('?>', lt + 2);
    } else if (text.startsWith('<!', lt)) {
      DOCTYPE.lastIndex = lt;
      if (!DOCTYPE.test(text)) refuse(UNCHECKED);
      p = DOCTYPE.lastIndex;
    } else if (text.startsWith('</', lt)) {
      if (!stack.pop()) refuse(BROKEN);
      p = after('>', lt + 2);
    } else {
      p = element(text, lt, doc, stack);
    }
  }
  if (stack.length || !doc.root) refuse(BROKEN);
  return doc;
}

function look(doc: Doc, text: string): void {
  doc.inherits ||= /inherit/i.test(text);
  doc.markers ||= /marker/i.test(text);
}

/** The opening tag at `at`; returns where it ends. */
function element(text: string, at: number, doc: Doc, stack: El[]): number {
  OPEN.lastIndex = at;
  const name = OPEN.exec(text)?.[1] ?? refuse(BROKEN);
  const el: El = { name: local(name), kids: [], refs: [], classes: [], chars: 0 };
  // XHTML in a <foreignObject> could bring its own style sheet.
  if (el.name === 'link') refuse(UNCHECKED);
  // Only text belongs in a style sheet; its pieces are read as one.
  if (stack.length && stack[stack.length - 1].name === 'style') refuse(UNCHECKED);
  const smil = SMIL.test(el.name);
  let p = OPEN.lastIndex;
  for (;;) {
    ATTR.lastIndex = p;
    const m = ATTR.exec(text);
    if (!m) break;
    p = ATTR.lastIndex;
    const attr = m[1];
    const value = decode((m[2] ?? m[3]).replace(/[\t\r\n]/g, ' ')); // as XML reads it
    el.chars += value.length;
    checkValue(value);
    look(doc, attr);
    look(doc, value);
    if (attr === 'id') el.id = value;
    else if (attr === 'class') el.classes = value.split(/\s+/);
    else if (attr === 'style') { for (const ref of declarations(plainCss(value))) el.refs.push(ref); }
    else if (smil && attr === 'attributeName') { if (/^\s*(?:class|d|points)\s*$/.test(value)) doc.animated.push(value.trim()); }
    // What an animation puts somewhere else is only checked for being no reference at all.
    else if (smil && local(attr) !== 'href') { for (const id of targets(value)) doc.animated.push(`#${id}`); }
    // Neither an animation's target nor a link's is drawn for it.
    else if (!smil && !(el.name === 'a' && local(attr) === 'href')) for (const id of targets(value)) el.refs.push({ prop: local(attr), id });
  }
  END.lastIndex = p;
  const end = END.exec(text) ?? refuse(BROKEN);
  if (stack.length) stack[stack.length - 1].kids.push(el);
  else if (doc.root) refuse(BROKEN);
  else doc.root = el;
  doc.all.push(el);
  if (el.name === 'style') doc.styles.push('');
  if (!end[1]) {
    stack.push(el);
    if (stack.length > MAX_DEPTH) refuse(REPEATS);
  }
  return END.lastIndex;
}

/** The references that style sheets add: by class, id or element name; any other selector counts for every element. */
function applyStyles(doc: Doc): void {
  const by = new Map<string, Rule[]>();
  const add = (selectors: string[], body: string) => {
    const rule: Rule = { refs: declarations(body), chars: body.length };
    if (!rule.refs.length && !body.includes('path(')) return;
    for (const selector of selectors) {
      const s = selector.trim();
      // `to` and `from` are steps of an animation.
      const key = /^[.#]?[A-Za-z_][\w-]*$/.test(s) && s !== 'to' && s !== 'from' ? s : '*';
      const list = by.get(key);
      if (list) list.push(rule); else by.set(key, [rule]);
    }
  };
  for (const sheet of doc.styles) {
    if (sheet.includes('\\') || /@import/i.test(sheet) || NESTED.test(sheet.replace(/[\t\r\n]/g, ''))) refuse(UNCHECKED);
    look(doc, sheet);
    if (!(sheet.includes('#') && sheet.includes('(')) && !sheet.includes('path(')) continue;
    const parts = plainCss(sheet).split(/([{}])/); // text, bracket, text, …
    for (let i = 0; i < parts.length; i += 2) {
      const [before, text, next] = [parts[i - 1], parts[i], parts[i + 1]];
      const last = text.lastIndexOf(';') + 1;
      if (before === '{' && next === '}') add(parts[i - 2].slice(parts[i - 2].lastIndexOf(';') + 1).split(','), text);
      // Nested rules, or a last one without its bracket.
      else if (next !== '{') add(['*'], text);
      else add(['*'], text.includes('(') ? text : text.slice(0, last));
    }
  }
  if (!by.size) return;
  let added = 0;
  for (const el of doc.all) {
    for (const key of new Set(['*', el.name, ...(el.id ? [`#${el.id}`] : []), ...el.classes.map((c) => `.${c}`)])) {
      for (const rule of by.get(key) ?? []) {
        added += 1 + rule.refs.length;
        if (added > MAX_STYLED) refuse(REPEATS);
        for (const ref of rule.refs) el.refs.push(ref);
        el.chars += rule.chars;
      }
    }
  }
}

/** How many elements the SVG adds up to beyond those it has, or why it isn't drawn. */
export function checkSvg(text: string): SvgCheck {
  try {
    const doc = read(text);
    applyStyles(doc);
    // The first one in the text wins, as in the browser.
    const byId = new Map<string, El>();
    let odd = false;
    for (const el of doc.all) {
      if (!el.id || byId.has(el.id)) continue;
      byId.set(el.id, el);
      odd ||= ODD_ID.test(el.id);
    }
    for (const a of doc.animated) {
      const id = a.startsWith('#') ? a.slice(1) : undefined;
      if (id === undefined ? a === 'class' || doc.markers : byId.has(id) || (odd && !COLOUR.test(id))) refuse(UNCHECKED);
    }
    // These don't pass from a group to what is in it, unless something says `inherit`.
    const own = doc.inherits ? /^href$/ : /^(?:href|mask|clip-path|filter)$/;

    const measure = (el: El, depth: number): { elements: number; vertices: number } => {
      if (el.size === 'open') return refuse(REPEATS); // refers to itself
      if (el.size) return el.size;
      if (depth > MAX_DEPTH) refuse(REPEATS);
      el.size = 'open';
      let elements = 1;
      let vertices = 1 + el.chars;
      for (const k of el.kids) {
        const s = measure(k, depth + 1);
        elements += s.elements;
        vertices += s.vertices;
      }
      const uses: { prop: string; size: { elements: number; vertices: number } }[] = [];
      for (const r of el.refs) {
        const t = byId.get(r.id);
        if (!t) {
          if (odd && !COLOUR.test(r.id)) refuse(UNCHECKED);
          continue;
        }
        // A gradient draws nothing of its own.
        if (/Gradient$/.test(t.name) && el.name !== 'use') continue;
        uses.push({ prop: r.prop, size: measure(t, depth + 1) });
      }
      for (const u of uses) {
        if (u.prop !== 'href') continue;
        elements += u.size.elements;
        vertices += u.size.vertices;
      }
      const [n, v] = [elements, vertices];
      for (const u of uses) {
        if (u.prop === 'href') continue;
        // A marker is drawn at every vertex, a fill or an unknown property by every element of the group.
        const everyVertex = u.prop.includes('--') || /marker(?!-start|-end)/.test(u.prop);
        elements += u.size.elements * (everyVertex ? v : own.test(u.prop) ? 1 : n) * (u.prop.includes('mask') ? MASK_COST : 1);
      }
      if (elements - doc.all.length > SVG_MAX_COPIES) refuse(REPEATS);
      return (el.size = { elements, vertices });
    };
    return { copies: Math.ceil(measure(doc.root!, 0).elements - doc.all.length) };
  } catch (e) {
    return { copies: 0, problem: e instanceof Refused ? e.message : BROKEN };
  }
}

/** A `checkSvg` for bytes; UTF-16 has zero bytes and is refused like any other text that can't be read as ASCII. */
export const checkSvgBytes = (bytes: Uint8Array): SvgCheck => checkSvg(new TextDecoder('utf-8').decode(bytes));
