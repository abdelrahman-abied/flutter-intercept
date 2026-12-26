// CONTRACTS §26.4: the words for an app error and for why a request is linked to it: what the evidence says, no more.
import { describe, expect, it } from 'vitest';
import { BADGE, blameTitle, errorKey, errorOrigin, errorsByExchange, errorTitle, LEAD, reasonWords, wordsText } from '../src/appErrors';
import type { AppError, ErrorEvidence, ErrorLink } from '../src/protocol';

const link = (over: Partial<ErrorLink> = {}): ErrorLink => ({ exchangeId: 'a', confidence: 'likely', evidence: [{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }], ...over });
const error = (over: Partial<AppError> = {}): AppError => ({
  id: 'err-1', at: 1, lastAt: 1, count: 1, sessionId: 's', source: 'flutter', message: "type 'Null' is not a subtype of type 'String'", frames: [], links: [link()], ...over,
});
const why = (evidence: ErrorEvidence[], ms?: number) => wordsText(reasonWords({ evidence }, ms));

describe('why a request is named', () => {
  it('says each kind of evidence in plain words', () => {
    expect(why([{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }])).toBe('name is null in this response, the app expects String');
    expect(why([{ kind: 'value', path: 'items[2].id', actual: 'missing' }])).toBe('items[2].id is missing in this response');
    expect(why([{ kind: 'value', path: 'id', expected: 'int', actual: 'String' }])).toBe('id is of type String in this response, the app expects int');
    expect(why([{ kind: 'value', path: '$', expected: 'Map<String, dynamic>', actual: 'empty List' }])).toBe('this response is an empty list, the app expects Map<String, dynamic>');
    expect(why([{ kind: 'quote' }])).toBe('the error quotes this response');
    expect(why([{ kind: 'http', detail: 'timeout' }], 300)).toBe('the app gave up after 300 ms');
    expect(why([{ kind: 'http', detail: 'timeout' }])).toBe('the app gave up waiting for the answer');
    expect(why([{ kind: 'http', detail: 'status', status: 404 }])).toBe('the error names this status, 404');
    expect(why([{ kind: 'http', detail: 'url' }])).toBe('the error names this URL');
    expect(why([{ kind: 'call', fn: 'Api.user' }])).toBe('same function Api.user');
    expect(why([{ kind: 'class', name: 'OrderTile' }])).toBe('same class OrderTile');
  });
  it('the strongest first, at most two; names of the app are kept apart as code', () => {
    const evidence: ErrorEvidence[] = [{ kind: 'class', name: 'A' }, { kind: 'call', fn: 'f' }, { kind: 'quote' }];
    expect(why(evidence)).toBe('the error quotes this response; same function f');
    expect(reasonWords({ evidence: [{ kind: 'call', fn: '\u202Egnitset' }] })).toEqual(['same function ', { code: '\u202Egnitset' }]);
    expect(why([])).toBe('');
  });
  it('only a likely one is said to have caused something', () => {
    expect(BADGE.likely).toBe('caused an error'); // §26.4's words
    for (const text of [BADGE.possible, LEAD.possible, blameTitle([{ error: error(), link: link({ confidence: 'possible' }) }])]) expect(text).not.toMatch(/caus/i);
    expect(blameTitle([{ error: error(), link: link() }])).toBe("Likely cause of an app error: type 'Null' is not a subtype of type 'String'\nname is null in this response, the app expects String");
  });
});

describe('the error itself', () => {
  it('its first line that says something, never endless', () => {
    expect(errorTitle('\n\n  Boom\nmore')).toBe('Boom');
    expect(errorTitle('')).toBe('Error without a message');
    expect(errorTitle('x'.repeat(5000))).toHaveLength(300);
  });
  it('who reported it', () => {
    expect(errorOrigin(error({ library: 'widgets library', widget: 'FutureBuilder<User>' }))).toBe('widgets library · FutureBuilder<User>');
    expect(errorOrigin(error({ source: 'unhandled' }))).toBe('uncaught');
    expect(errorOrigin(error())).toBe('Flutter');
  });
  it('is the same one only with the same time: ids start again with the host', () => {
    expect(errorKey(error({ count: 9, lastAt: 5 }))).toBe(errorKey(error()));
    expect(errorKey(error({ at: 2 }))).not.toBe(errorKey(error()));
  });
});

it('by request: a likely link first, then the newest error', () => {
  const list = [
    error({ id: 'err-1', lastAt: 9, links: [link({ confidence: 'possible' })] }), error({ id: 'err-2', lastAt: 2 }),
    error({ id: 'err-3', lastAt: 3, links: [link(), link({ exchangeId: 'b' })] }), error({ id: 'err-4', links: [] }),
  ];
  const by = errorsByExchange(list);
  expect(by.get('a')!.map((b) => b.error.id)).toEqual(['err-3', 'err-2', 'err-1']);
  expect(by.get('b')!.map((b) => b.error.id)).toEqual(['err-3']);
  expect(by.size).toBe(2);
  expect(blameTitle(by.get('a')!)).toMatch(/\n\+2 more$/);
  expect(errorsByExchange([error({ links: [link({ exchangeId: '__proto__' })] })]).get('__proto__')).toHaveLength(1);
});
