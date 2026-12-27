// Texts printed by Dart 3.14.4, dio 5.11 and json_annotation 4.12.
import { describe, expect, it } from 'vitest';
import { fromFlutterError } from '../../src/errors/structured';
import { hidePathKeys, hideQuotedText, jsonType, readMessage } from '../../src/errors/message';
import { cleanLine, cleanText, widgetName } from '../../src/errors/text';
import { expectWithin } from './timing';

describe('what an error text says', () => {
  it('reads type errors, only about types JSON has', () => {
    expect(readMessage("type 'Null' is not a subtype of type 'String' in type cast")).toEqual({ type: { actual: 'Null', expected: 'String' } });
    expect(readMessage("type '_Map<String, dynamic>' is not a subtype of type 'List<dynamic>' in type cast")).toEqual({ type: { actual: 'Map', expected: 'List<dynamic>' } });
    expect(readMessage("type 'User' is not a subtype of type 'Order' in type cast")).toEqual({});
    expect(readMessage("type 'Future<dynamic>' is not a subtype of type 'List<dynamic>'")).toEqual({});
    // json['name'] on a List: the String is the key, not a value
    expect(readMessage("type 'String' is not a subtype of type 'int' of 'index'")).toEqual({ listIndexed: true });
    // wrapped by the framework at 100 columns
    expect(readMessage("type 'List<dynamic>' is not a subtype of type\n'List<String>' in type cast").type).toEqual({ actual: 'List', expected: 'List<String>' });
    for (const [dart, json] of [['_InternalLinkedHashMap<String, dynamic>', 'Map'], ['JSArray<dynamic>', 'List'], ['_GrowableList<int>', 'List'], ['_ConstMap<String, int>', undefined], ['JSString', 'String'], ['DateTime', undefined]] as const) expect([dart, jsonType(dart)]).toEqual([dart, json]);
  });

  it('reads null checks, members called on null or on another type, and empty lists', () => {
    expect(readMessage('Null check operator used on a null value')).toEqual({ isNull: true });
    expect(readMessage('NoSuchMethodError: The method \'[]\' was called on null.\nReceiver: null\nTried calling: []("city")')).toEqual({ isNull: true });
    expect(readMessage("NoSuchMethodError: The getter 'length' was called on null.\nReceiver: null\nTried calling: length")).toEqual({ isNull: true });
    expect(readMessage("NoSuchMethodError: Class 'int' has no instance method 'toLowerCase'.\nReceiver: 1\nTried calling: toLowerCase()")).toEqual({ type: { actual: 'int', expected: '' } });
    for (const m of ['Bad state: No element', 'RangeError (length): Invalid value: Valid value range is empty: 0', 'RangeError (index): Index out of range: no indices are valid: 0']) expect(readMessage(m)).toEqual({ empty: true });
    for (const m of ["LateInitializationError: Field 'token' has not been initialized.", 'Bad state: No selected tab', 'RangeError (length): Invalid value: Not in inclusive range 0..2: 3', 'A RenderFlex overflowed by 404 pixels on the right.', 'setState() called after dispose(): _FooState#1a2b3(lifecycle state: defunct, not mounted)']) expect([m, readMessage(m)]).toEqual([m, {}]);
  });

  it('reads which value was meant when Dart names an argument (CONTRACTS §28.4)', () => {
    // json['items'].map((e) => …) and .forEach with a Map there
    expect(readMessage("type '(dynamic) => Item' is not a subtype of type '(String, dynamic) => MapEntry<dynamic, dynamic>' of 'transform'")).toEqual({ type: { actual: 'Map', expected: 'List' } });
    expect(readMessage("type '(dynamic) => void' is not a subtype of type '(String, dynamic) => void' of 'action'")).toEqual({ type: { actual: 'Map', expected: 'List' } });
    expect(readMessage("type '(dynamic) => Item' is not a subtype of type '(String, dynamic) => void' of 'onItem'")).toEqual({});
    // json['price'] + 1 with a String there
    expect(readMessage("type 'int' is not a subtype of type 'String' of 'other'")).toEqual({ type: { actual: 'String', expected: 'num' } });
    expect(readMessage("type 'Null' is not a subtype of type 'String' of 'other'")).toEqual({ type: { actual: 'Null', expected: 'String' } });
  });

  it('reads the key json_serializable names', () => {
    const checked = (inner: string) => `CheckedFromJsonException\nCould not create \`User\`.\nThere is a problem with "first_name".\n${inner}`;
    expect(readMessage(checked("type 'Null' is not a subtype of type 'String' in type cast"))).toEqual({ key: 'first_name', type: { actual: 'Null', expected: 'String' } });
    expect(readMessage(checked('Invalid date format'))).toEqual({ key: 'first_name', badDate: true });
    expect(readMessage(checked('`gold` is not one of the supported values: silver, bronze'))).toEqual({ key: 'first_name', value: 'gold' });
    expect(readMessage(checked('A value must be provided. Supported values: silver, bronze'))).toEqual({ key: 'first_name', isNull: true });
    expect(readMessage('MissingRequiredKeysException: Required keys are missing: name, id.')).toEqual({ key: 'name', requiredKey: true });
    expect(readMessage('MissingRequiredKeysException: Required keys are missing: name.')).toEqual({ key: 'name', requiredKey: true });
    expect(readMessage('DisallowedNullValueException: These keys had `null` values, which is not allowed: [name, id]')).toEqual({ key: 'name', isNull: true });
  });

  it('reads what a FormatException shows', () => {
    expect(readMessage('FormatException: Unexpected character (at character 1)\n<html><body>\n^')).toEqual({ quote: { text: '<html><body>', cutBefore: false, cutAfter: false, line: 1, character: 1 } });
    expect(readMessage('FormatException: Unexpected character (at line 2, character 7)\n "b": }\n      ^\n').quote).toEqual({ text: ' "b": }', cutBefore: false, cutAfter: false, line: 2, character: 7 });
    expect(readMessage(`FormatException: Unexpected character (at character 115)\n...${'a'.repeat(33)}": x, "${'b'.repeat(32)}...\n${' '.repeat(39)}^`).quote).toMatchObject({ cutBefore: true, cutAfter: true, character: 115 });
    expect(readMessage('FormatException: Unexpected end of input (at character 1)\n\n^').quote).toEqual({ text: '', cutBefore: false, cutAfter: false, line: 1, character: 1 });
    expect(readMessage('DioException [unknown]: null\nError: FormatException: Unexpected character (at character 1)\nnope\n^').quote?.text).toBe('nope');
    expect(readMessage('FormatException: Invalid UTF-8 byte (at offset 0)')).toEqual({});
    // Dio decodes the bytes: no text, only where it ended
    expect(readMessage('DioException [unknown]: null\nError: FormatException: Unexpected end of input (at offset 26)')).toEqual({ endsAt: 26 });
    expect(readMessage('FormatException: Unexpected character (at offset 26)')).toEqual({});
    // one value, not a place in a text
    expect(readMessage('FormatException: Invalid date format\n31/12/2026')).toEqual({ badDate: true, value: '31/12/2026' });
    expect(readMessage('FormatException: Invalid double\nabc')).toEqual({ value: 'abc' });
    expect(readMessage('FormatException: Invalid radix-10 number (at character 1)\nabc\n^\n')).toEqual({ value: 'abc' });
    expect(readMessage('Invalid argument (name): No enum value with that name: "abc"')).toEqual({ value: 'abc' });
    expect(readMessage('Invalid argument(s): `gold` is not one of the supported values: silver')).toEqual({ value: 'gold' });
  });

  it('reads the status, and tells a status from any number', () => {
    const status = (m: string) => readMessage(m).status;
    for (const m of ['Exception: Request failed with status: 404.', 'ApiException(statusCode: 404, message: x)', 'HTTP 404', 'HTTP/1.1 404', 'HTTP error 404', 'HttpException: 404', 'Exception: 404 Not Found', 'Exception: {status: 404}', '{"status_code":404}', 'Failed (404 - Not Found)', 'DioException [bad response]: This exception was thrown because the response has a\nstatus code of 404 and RequestOptions.validateStatus was configured to throw']) expect([m, status(m)]).toEqual([m, { code: 404, sure: true }]);
    for (const m of ['Exception: Error 404', 'Exception: 404', 'code: 404', 'Failed: 404']) expect([m, status(m)]).toEqual([m, { code: 404, sure: false }]);
    for (const m of ['A RenderFlex overflowed by 404 pixels', 'index 404 out of range', 'status 4040', 'status code of null', 'Exception: 200', 'item 500 is missing', 'statuses: 12']) expect([m, status(m)]).toEqual([m, undefined]);
  });

  it('reads addresses and durations', () => {
    expect(readMessage('ClientException: Connection closed before full header was received, uri=https://api.test/a?b=1').uri).toBe('https://api.test/a?b=1');
    expect(readMessage('HttpException: Connection closed before full header was received, uri = https://api.test/a')).toEqual({ uri: 'https://api.test/a' });
    expect(readMessage('ClientException with SocketException: Connection refused (OS Error: Connection refused, errno = 61), address = API.test, port = 8080, uri=http://api.test:8080/x')).toEqual({ uri: 'http://api.test:8080/x', host: { name: 'api.test', port: 8080 } });
    expect(readMessage("DioException [connection error]: The connection errored: Failed host lookup: 'api.test' This indicates an error which most likely cannot be solved by the library.\nError: SocketException: Failed host lookup: 'api.test' (OS Error: nodename nor servname provided, or not known, errno = 8)")).toEqual({ host: { name: 'api.test' } });
    expect(readMessage('SocketException: Connection refused, address = , port = ')).toEqual({});
    expect(readMessage('uri=, uri = x, uri=')).toEqual({});
    expect(readMessage('TimeoutException after 0:00:10.000000: Future not completed')).toEqual({ timeoutMs: 10000 });
    expect(readMessage('DioException [receive timeout]: The request took longer than 0:01:00.500000 to receive data. It was aborted.').timeoutMs).toBe(60500);
  });

  it('stays fast on hostile text', async () => {
    const parts = ["type '", 'status  ', 'HTTP ', 'uri=', 'SocketException: address = ', 'FormatException: ', '`', '"', '(at line 1, ', 'Invalid argument(', 'There is a problem with "', 'error:', ' ', "Class '", 'aaaaaaaa', '\n'];
    await expectWithin(() => {
      for (const p of parts) {
        const m = p.repeat(Math.ceil(2000 / p.length)).slice(0, 2000);
        readMessage(m);
        hideQuotedText(m);
      }
    }, 60);
  });
});

describe('hiding what an error quotes', () => {
  it('replaces response text and keeps the rest', () => {
    expect(hideQuotedText('FormatException: Unexpected character (at character 1)\n{"token":"abc"\n^\n\nmore')).toBe('FormatException: Unexpected character (at character 1)\n[response text]');
    expect(hideQuotedText('Error: FormatException: Invalid date format\nsecret\n^\nsecret')).toBe('Error: FormatException: Invalid date format\n[response text]');
    expect(hideQuotedText("NoSuchMethodError: Class 'String' has no instance getter 'x'.\nReceiver: \"secret\"\nTried calling: x")).toBe("NoSuchMethodError: Class 'String' has no instance getter 'x'.\nReceiver: [response text]\nTried calling: x");
    expect(hideQuotedText('Invalid argument(s): `gold` is not one of the supported values: silver')).toBe('Invalid argument(s): [response text] is not one of the supported values: silver');
    expect(hideQuotedText('Invalid argument (name): No enum value with that name: "abc"')).toBe('Invalid argument (name): No enum value with that name: "[response text]"');
    for (const m of ["type 'Null' is not a subtype of type 'String'", "NoSuchMethodError: The getter 'x' was called on null.\nReceiver: null\nTried calling: x"]) expect(hideQuotedText(m)).toBe(m);
  });
});

describe('hiding on the safe side', () => {
  const S = 'SECRET-1234';
  const no = 'is not one of the supported values: x';
  it.each([
    [`FormatException: ${S}`, 'FormatException: [response text]'],
    [`FormatException: Invalid date format ${S}`, 'FormatException: [response text]'],
    [`Exception: ${S} FormatException: Invalid date format\n${S}`, '[response text] FormatException: Invalid date format\n[response text]'],
    [`FormatException: Unexpected character (at character 1)\nabc\n^\nFormatException: Unexpected character (at character 1)\n${S}\n^\n`, 'FormatException: Unexpected character (at character 1)\n[response text]'],
    [`FormatException: Unexpected character (at line 2, character 1)\n^\n${S}`, 'FormatException: Unexpected character (at line 2, character 1)\n[response text]'],
    [`CheckedFromJsonException\nCould not create \`User\`.\nThere is a problem with "at".\nFormatException: Invalid date format\n${S}`, 'CheckedFromJsonException\nCould not create `User`.\nThere is a problem with "at".\nFormatException: Invalid date format\n[response text]'],
    [`DioException [unknown]: null\nError: FormatException: Unexpected end of input (at character 1)\n${S}`, 'DioException [unknown]: null\nError: FormatException: Unexpected end of input (at character 1)\n[response text]'],
    [`NoSuchMethodError: Class 'String' has no instance method 'foo'.\nReceiver: "${S}"\nTried calling: foo("${S}")`, "NoSuchMethodError: Class 'String' has no instance method 'foo'.\nReceiver: [response text]\nTried calling: foo([response text])"],
    [`NoSuchMethodError: x\nReceiver: "a\n${S}\nTried calling: y\n${S}"\nTried calling: x="${S}\n${S}"`, 'NoSuchMethodError: x\nReceiver: [response text]\nTried calling: x[response text]'],
    [`Invalid argument(s): \`a\` ${no}\nInvalid argument(s): \`${S}\` ${no}`, `Invalid argument(s): [response text] ${no}`],
    [`CheckedFromJsonException\nCould not create \`User\`.\nThere is a problem with "a".\n\`${S}\`\n${S}\` ${no}`, `CheckedFromJsonException\nCould not create \`User\`.\nThere is a problem with "a".\n[response text] ${no}`],
    [`Invalid argument (status): No enum value with that name: "${S}"${S}"`, 'Invalid argument (status): No enum value with that name: "[response text]"'],
    [`Invalid argument (value): must be positive: "${S}"`, 'Invalid argument (value): [response text]'],
    [`There is a problem with "age".\nInvalid argument: ${S}\n${S}`, 'There is a problem with "age".\nInvalid argument: [response text]'],
    [`Invalid argument(s): no level "${S}" 'here'`, 'Invalid argument(s): no level [response text]'],
    [`UnrecognizedKeysException: Unrecognized keys: [${S}, a]; supported keys: [id]`, 'UnrecognizedKeysException: Unrecognized keys: [[response text]]; supported keys: [id]'],
    [`Exception: Failed: {"name":"${S}"}`, 'Exception: Failed: [response text]'],
    [`Exception: {error: ${S}}`, 'Exception: [response text]'],
    [`Exception: <!DOCTYPE html><p>${S}`, 'Exception: [response text]'],
  ])('%j', (message, shown) => {
    expect(hideQuotedText(message)).toBe(shown);
    expect(hideQuotedText(message)).not.toContain('SECRET');
  });

  it('keeps errors that quote nothing', () => {
    for (const m of [
      'Bad state: No element', 'Exception: Failed to load album', 'FormatException', 'FormatException: Invalid double', "type 'List<dynamic>' is not a subtype of type 'Map<String, dynamic>' in type cast",
      "NoSuchMethodError: The method 'foo' was called on null.\nReceiver: null\nTried calling: foo()", "NoSuchMethodError: x\nReceiver: Instance of 'User'\nTried calling: name", 'Invalid argument(s): Id must be set',
      'TimeoutException after 0:00:10.000000: Future not completed', 'RangeError (index): Index out of range: index should be less than 3: 5',
    ]) expect(hideQuotedText(m)).toBe(m);
  });

  it('hides the keys of a path that may be data', () => {
    expect(hidePathKeys('sessions.sk_live_4eC39Hq.name')).toBe('*.*.name');
    expect(hidePathKeys('data.users[2].mona[0].tags[1]')).toBe('data.users[2].*[0].tags[1]');
    expect(hidePathKeys('…yJhbGci.x.name')).toBe('*.*.name');
    for (const p of ['$', '[0].title', '[3]', 'name', '*.name']) expect(hidePathKeys(p)).toBe(p);
  });
});

describe('cleaning', () => {
  it('removes control characters, never splits a character, keeps newlines', () => {
    expect(cleanText(' a\0b\x1b[1m\u202ec\r\n d\t ', 100)).toBe('ab[1mc\n d');
    expect(cleanText('ab😀', 3)).toBe('ab');
    expect(cleanText('ab😀', 4)).toBe('ab😀');
    expect(cleanLine('a\n\n b', 100)).toBe('a b');
    expect(cleanText('x'.repeat(5000), 2000)).toHaveLength(2000);
  });

  it('names a widget without its place', () => {
    expect(widgetName('FutureBuilder<User> FutureBuilder:file:///Users/me/app/lib/main.dart:21:41')).toBe('FutureBuilder<User>');
    expect(widgetName("Text-[<'a b'>] Text:file:///C:/My%20app/lib/main.dart:1:2")).toBe("Text-[<'a b'>]");
    expect(widgetName('FutureBuilder:file:///Users/me/app/lib/main.dart:21:41')).toBe('FutureBuilder');
    expect(widgetName('Text')).toBe('Text');
  });
});

describe('Flutter.Error events', () => {
  const summary = (description: string) => ({ type: 'ErrorSummary', description, level: 'summary' });
  const stack = (name: string, ...lines: string[]) => ({ type: 'DiagnosticsStackTrace', name, properties: lines.map((description) => ({ description })) });

  it('takes the stack of the error, not of something it mentions', () => {
    const e = fromFlutterError({
      description: 'Exception caught by scheduler library',
      properties: [summary('Bad state: x'), stack('When the widget was created', '#0 a (package:app/a.dart:1:1)'), stack('When the exception was thrown, this was the stack', '#0 b (package:app/b.dart:2:2)', '(elided 3 frames)'), stack('And', '#0 c (package:app/c.dart:3:3)')],
    });
    expect(e).toEqual({ source: 'flutter', message: 'Bad state: x', library: 'scheduler library', stack: '#0 b (package:app/b.dart:2:2)\n(elided 3 frames)' });
  });

  it('survives any data', () => {
    for (const d of [undefined, null, 1, 'x', [], {}, { properties: 5 }, { properties: [null, 1, [], { type: 1, description: {} }] }, { description: 'Exception caught by x', children: {} }]) expect(fromFlutterError(d)).toBeUndefined();
    expect(fromFlutterError({ properties: [{ type: 'ErrorDescription', description: 'only this' }] })).toEqual({ source: 'flutter', message: 'only this', stack: '' });
  });

  it('visits a bounded part of a deep or wide tree', async () => {
    let deep: object = summary('deep');
    for (let i = 0; i < 100_000; i++) deep = { type: 'DiagnosticsBlock', children: [deep] };
    const wide = { properties: [...Array.from({ length: 200_000 }, () => ({ description: 'x', children: [{}] })), summary('last')] };
    await expectWithin(() => {
      expect(fromFlutterError(deep)).toBeUndefined();
      expect(fromFlutterError(wide)).toBeUndefined();
    }, 50);
    expect(fromFlutterError({ properties: [{ children: [{ children: [summary('deep')] }] }, summary('next')] })?.message).toBe('deep');
  });
});
