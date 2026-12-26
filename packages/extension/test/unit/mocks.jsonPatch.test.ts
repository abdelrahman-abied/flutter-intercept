// CONTRACTS §27.7: JSON Patch (RFC 6902) on remembered records — the RFC's appendix A, all or nothing, the limits,
// 400 / 409, refused keys, the id, secret fields, and the store and host around it.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestHandler, Rule } from '@flutter-intercept/proxy';
import { compileRules, findRule } from '@flutter-intercept/proxy/rules';
import { MockCollectionsCore } from '../../src/mocks/core';
import { applyJsonPatch, PATCH_LIMITS } from '../../src/mocks/jsonPatch';
import { collectionParsers } from '../../src/mocks/parsers';
import { cleanJson, detectResources, parseJsonText, stringifyJson, type JsonRecord } from '../../src/mocks/resources';
import { ResourceStore } from '../../src/mocks/store';
import { STORE_LIMITS, type MockEndpoint, type MockExample } from '../../src/mocks/types';
import { SharedRulesCore } from '../../src/rules/core';
import { FakeFs, FakeMemento, FILE, fakeValidateRule, ROOT } from './rules.fakes';
import { todoCollection } from './mocks.todo';
import { TIME_SCALE } from './timing';

vi.mock('vscode', () => ({}));

/** As the store holds a record: null-prototype, numbers with their text. */
function record(text: string): JsonRecord {
  const p = parseJsonText(text);
  const c = cleanJson(p.ok ? p.value : undefined);
  if (!c.ok) throw new Error(c.reason);
  return c.value as JsonRecord;
}
function patch(doc: string | object, ops: string | unknown) {
  const parsed = parseJsonText(typeof ops === 'string' ? ops : JSON.stringify(ops));
  return applyJsonPatch(record(typeof doc === 'string' ? doc : JSON.stringify(doc)), parsed.ok ? parsed.value : undefined);
}
/** The record as text after the patch, or the status it was refused with. */
function out(doc: string | object, ops: string | unknown): string | number {
  const r = patch(doc, ops);
  return r.ok ? stringifyJson(r.record) : r.status;
}

describe('RFC 6902 appendix A', () => {
  const cases: [string, object, unknown, object | number][] = [
    ['A.1 adding an object member', { foo: 'bar' }, [{ op: 'add', path: '/baz', value: 'qux' }], { foo: 'bar', baz: 'qux' }],
    ['A.2 adding an array element', { foo: ['bar', 'baz'] }, [{ op: 'add', path: '/foo/1', value: 'qux' }], { foo: ['bar', 'qux', 'baz'] }],
    ['A.3 removing an object member', { baz: 'qux', foo: 'bar' }, [{ op: 'remove', path: '/baz' }], { foo: 'bar' }],
    ['A.4 removing an array element', { foo: ['bar', 'qux', 'baz'] }, [{ op: 'remove', path: '/foo/1' }], { foo: ['bar', 'baz'] }],
    ['A.5 replacing a value', { baz: 'qux', foo: 'bar' }, [{ op: 'replace', path: '/baz', value: 'boo' }], { baz: 'boo', foo: 'bar' }],
    [
      'A.6 moving a value',
      { foo: { bar: 'baz', waldo: 'fred' }, qux: { corge: 'grault' } },
      [{ op: 'move', from: '/foo/waldo', path: '/qux/thud' }],
      { foo: { bar: 'baz' }, qux: { corge: 'grault', thud: 'fred' } },
    ],
    ['A.7 moving an array element', { foo: ['all', 'grass', 'cows', 'eat'] }, [{ op: 'move', from: '/foo/1', path: '/foo/3' }], { foo: ['all', 'cows', 'eat', 'grass'] }],
    [
      'A.8 testing a value: success',
      { baz: 'qux', foo: ['a', 2, 'c'] },
      [{ op: 'test', path: '/baz', value: 'qux' }, { op: 'test', path: '/foo/1', value: 2 }],
      { baz: 'qux', foo: ['a', 2, 'c'] },
    ],
    ['A.9 testing a value: error', { baz: 'qux' }, [{ op: 'test', path: '/baz', value: 'bar' }], 409],
    ['A.10 adding a nested member object', { foo: 'bar' }, [{ op: 'add', path: '/child', value: { grandchild: {} } }], { foo: 'bar', child: { grandchild: {} } }],
    ['A.11 ignoring unrecognised elements', { foo: 'bar' }, [{ op: 'add', path: '/baz', value: 'qux', xyz: 123 }], { foo: 'bar', baz: 'qux' }],
    ['A.12 adding to a nonexistent target', { foo: 'bar' }, [{ op: 'add', path: '/baz/bat', value: 'qux' }], 409],
    ['A.14 ~ escape ordering', { '/': 9, '~1': 10 }, [{ op: 'test', path: '/~01', value: 10 }], { '/': 9, '~1': 10 }],
    ['A.15 comparing strings and numbers', { '/': 9, '~1': 10 }, [{ op: 'test', path: '/~01', value: '10' }], 409],
    ['A.16 adding an array value', { foo: ['bar'] }, [{ op: 'add', path: '/foo/-', value: ['abc', 'def'] }], { foo: ['bar', ['abc', 'def']] }],
  ];
  it.each(cases)('%s', (_name, doc, ops, expected) => {
    expect(out(doc, ops)).toBe(typeof expected === 'number' ? expected : JSON.stringify(expected));
  });

  it('A.13 an invalid document: with two "op" members the last counts (JSON.parse), here removing what is not there', () => {
    expect(out({ foo: 'bar' }, '[{"op":"add","path":"/baz","value":"qux","op":"remove"}]')).toBe(409);
  });
});

describe('operations', () => {
  it('add replaces a member that is there; replace and remove need it; the whole record can be replaced and tested', () => {
    expect(out({ a: 1 }, [{ op: 'add', path: '/a', value: null }])).toBe('{"a":null}');
    expect(out({ a: null }, [{ op: 'replace', path: '/a', value: 2 }])).toBe('{"a":2}');
    expect(out({ a: 1 }, [{ op: 'replace', path: '/b', value: 2 }])).toBe(409);
    expect(out({ a: 1 }, [{ op: 'remove', path: '/b' }])).toBe(409);
    expect(out({ a: 1 }, [{ op: 'replace', path: '', value: { b: 2 } }, { op: 'add', path: '/c', value: 3 }])).toBe('{"b":2,"c":3}');
    expect(out({ a: { x: 1, y: [2] } }, [{ op: 'test', path: '', value: { a: { y: [2], x: 1 } } }])).toBe('{"a":{"x":1,"y":[2]}}');
    expect(out({ a: 1 }, [{ op: 'replace', path: '', value: [1] }])).toBe(400);
    expect(out({ a: 1 }, [{ op: 'remove', path: '' }])).toBe(400);
    expect(out({ '': 1 }, [{ op: 'replace', path: '/', value: 2 }])).toBe('{"":2}');
  });

  it('list indexes: the end by its number or "-", never past it, no leading zeros, "-" only to add', () => {
    const doc = { l: ['a', 'b'] };
    expect(out(doc, [{ op: 'add', path: '/l/2', value: 'c' }])).toBe('{"l":["a","b","c"]}');
    expect(out(doc, [{ op: 'add', path: '/l/0', value: 'c' }])).toBe('{"l":["c","a","b"]}');
    expect(out(doc, [{ op: 'copy', from: '/l/0', path: '/l/-' }])).toBe('{"l":["a","b","a"]}');
    for (const path of ['/l/3', '/l/01', '/l/-1', '/l/x', '/l/1e0', '/l/']) expect(out(doc, [{ op: 'add', path, value: 'c' }]), path).toBe(409);
    for (const path of ['/l/-', '/l/2', '/l/00', '/l/length']) {
      expect(out(doc, [{ op: 'remove', path }]), path).toBe(409);
      expect(out(doc, [{ op: 'test', path, value: 2 }]), path).toBe(409);
      expect(out(doc, [{ op: 'replace', path, value: 2 }]), path).toBe(409);
    }
    expect(out({ s: 'text' }, [{ op: 'test', path: '/s/0', value: 't' }])).toBe(409);
  });

  it('move: not into its own child (400, whatever is there), onto itself a no-op, down a list by the index after the removal', () => {
    expect(out({ a: { b: 1 } }, [{ op: 'move', from: '/a', path: '/a/b/c' }])).toBe(400);
    expect(out({}, [{ op: 'move', from: '', path: '/a' }])).toBe(400);
    expect(out({ a: 1, b: 2 }, [{ op: 'move', from: '/a', path: '/a' }])).toBe('{"a":1,"b":2}');
    expect(out({ b: 2 }, [{ op: 'move', from: '/a', path: '/a' }])).toBe(409);
    expect(out({ ab: 1, a: {} }, [{ op: 'move', from: '/ab', path: '/a/b' }])).toBe('{"a":{"b":1}}');
    expect(out({ a: { b: 1 } }, [{ op: 'move', from: '/a/b', path: '/a' }])).toBe('{"a":1}');
    expect(out({ l: [{ n: 0 }, { n: 1 }] }, [{ op: 'move', from: '/l/0', path: '/l/0/was' }])).toBe(400);
    expect(out({ l: [0, 1] }, [{ op: 'move', from: '/l/0', path: '/l/2' }])).toBe(409);
  });

  it('copy: a copy of its own, also into its own child', () => {
    expect(out({ a: { x: 1 } }, [{ op: 'copy', from: '/a', path: '/b' }, { op: 'replace', path: '/b/x', value: 2 }])).toBe('{"a":{"x":1},"b":{"x":2}}');
    expect(out({ a: { x: 1 } }, [{ op: 'copy', from: '/a', path: '/a/y' }])).toBe('{"a":{"x":1,"y":{"x":1}}}');
    expect(out({ a: 1 }, [{ op: 'copy', from: '/b', path: '/c' }])).toBe(409);
  });

  it('test: nested values, numbers by value, lists in order, null is not missing', () => {
    const doc = '{"p":1.50,"n":{"a":[1,{"b":null}],"c":true}}';
    const t = (path: string, value: string) => out(doc, `[{"op":"test","path":"${path}","value":${value}}]`);
    expect(t('/p', '1.5')).toBe(doc);
    expect(t('/p', '15e-1')).toBe(doc);
    expect(t('/n', '{"c":true,"a":[1.0,{"b":null}]}')).toBe(doc);
    for (const v of ['{"c":true,"a":[{"b":null},1]}', '{"c":true}', '{"c":true,"a":[1,{"b":null}],"d":1}', '{"c":true,"a":[1,{"b":0}]}', '[]', 'null', '"x"']) expect(t('/n', v), v).toBe(409);
    expect(t('/n/a', '{"0":1,"1":{"b":null}}')).toBe(409);
    expect(t('/n/x', 'null')).toBe(409);
  });

  it('numbers keep how they were written, also in lists that change (a double in Dart stays one)', () => {
    expect(out('{"l":[1.0,2,3.50]}', '[{"op":"add","path":"/l/0","value":9.90},{"op":"remove","path":"/l/2"},{"op":"copy","from":"/l/0","path":"/p"},{"op":"move","from":"/l/2","path":"/l/0"}]')).toBe('{"l":[3.50,9.90,1.0],"p":9.90}');
    expect(out('{"l":[1,1.0]}', '[{"op":"remove","path":"/l/0"},{"op":"add","path":"/l/-","value":1}]')).toBe('{"l":[1.0,1]}');
  });
});

describe('wrong documents and limits', () => {
  it('400 for a document that is not a JSON Patch, before anything of the record is looked at', () => {
    const wrong: unknown[] = [
      { op: 'add', path: '/a', value: 1 }, null, 'x', 7,
      [null], [[]], [{}], [{ op: 'ADD', path: '/a', value: 1 }], [{ op: 'toString', path: '/a', value: 1 }], [{ op: 'add', value: 1 }], [{ op: 'add', path: 'a', value: 1 }],
      [{ op: 'add', path: '/a~2', value: 1 }], [{ op: 'add', path: '/a~', value: 1 }], [{ op: 'add', path: ['a'], value: 1 }], [{ op: 'add', path: '/a' }],
      [{ op: 'replace', path: '/a' }], [{ op: 'test', path: '/a' }], [{ op: 'copy', path: '/a' }], [{ op: 'move', path: '/a', from: 'b' }],
    ];
    for (const doc of wrong) {
      // the first operation alone would be a 409
      const ops = Array.isArray(doc) ? [{ op: 'remove', path: '/nope' }, ...doc] : doc;
      expect(out({ a: 1 }, ops), JSON.stringify(doc)).toBe(400);
    }
    expect(out({ a: 1 }, [])).toBe('{"a":1}');
  });

  it('refuses __proto__, constructor and prototype anywhere in a pointer; as keys of a value they are data or dropped', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      for (const path of [`/${key}`, `/a/${key}`, `/${key}/polluted`]) {
        for (const op of ['add', 'replace', 'test', 'remove']) expect(out({ a: {} }, [{ op, path, value: 1 }]), `${op} ${path}`).toBe(400);
        expect(out({ a: {} }, [{ op: 'copy', from: path, path: '/b' }])).toBe(400);
        expect(out({ a: {} }, [{ op: 'move', from: '/a', path }])).toBe(400);
      }
    }
    const r = patch({}, '[{"op":"add","path":"/v","value":{"__proto__":{"polluted":1},"constructor":2}}]');
    expect(r.ok && stringifyJson(r.record)).toBe('{"v":{"constructor":2}}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('100 operations, 32 levels in a pointer, 32 levels in the record', () => {
    const add = (n: number) => Array.from({ length: n }, () => ({ op: 'add', path: '/l/-', value: 1 }));
    expect(out({ l: [] }, add(PATCH_LIMITS.operations))).toBe(`{"l":[${Array(100).fill(1).join(',')}]}`);
    expect(patch({ l: [] }, add(PATCH_LIMITS.operations + 1))).toEqual({ ok: false, status: 400, reason: 'more than 100 operations' });
    expect(patch({}, [{ op: 'test', path: '/a'.repeat(32), value: 1 }])).toMatchObject({ status: 409 });
    expect(patch({}, [{ op: 'test', path: '/a'.repeat(33), value: 1 }])).toMatchObject({ status: 400, operation: 1 });
    const nest = (n: number): unknown => (n === 0 ? 1 : [nest(n - 1)]);
    expect(patch({}, [{ op: 'add', path: '/v', value: nest(STORE_LIMITS.recordDepth - 1) }]).ok).toBe(true);
    expect(patch({}, [{ op: 'add', path: '/v', value: nest(STORE_LIMITS.recordDepth) }])).toMatchObject({ ok: false, status: 400 });
    // one level more each time
    expect(patch({ a: {} }, Array.from({ length: 40 }, () => ({ op: 'copy', from: '', path: '/a' })))).toMatchObject({ ok: false, status: 400 });
  });

  it('a copy that doubles the record each time stops at 1 MB copied, quickly', () => {
    const t0 = performance.now();
    const r = patch({ l: ['x'.repeat(1000)] }, Array.from({ length: 100 }, () => ({ op: 'copy', from: '/l', path: '/l/-' })));
    expect(r).toMatchObject({ ok: false, status: 507 });
    expect(performance.now() - t0).toBeLessThan(500 * TIME_SCALE);
  });

  it('100 operations on a long list and 100 tests of a big record stay quick', () => {
    const doc = JSON.stringify({ l: Array.from({ length: 100_000 }, (_, i) => i) });
    const t0 = performance.now();
    expect(patch(doc, Array.from({ length: 100 }, () => ({ op: 'add', path: '/l/0', value: 0.5 }))).ok).toBe(true);
    expect(patch(doc, Array.from({ length: 100 }, () => ({ op: 'test', path: '/l/99999', value: 99999 }))).ok).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1500 * TIME_SCALE);
  });

  it('a reason names the operation and never a value or a pointer', () => {
    const r = patch({ card: '4111' }, [{ op: 'test', path: '/card', value: 'planted-value' }]);
    expect(r).toEqual({ ok: false, status: 409, reason: 'the test failed', operation: 1 });
    expect(JSON.stringify(patch({}, [{ op: 'remove', path: '/planted-key' }]))).not.toContain('planted');
  });
});

describe('secret fields are never kept (REVIEW-16 #4)', () => {
  it('a value under a secret name is passed over, alone, nested, in lists and in a value, and the rest applies', () => {
    const doc = { id: 1, name: 'Sara', auth: {}, devices: [{}] };
    const ops = [
      { op: 'add', path: '/password', value: 'planted' },
      { op: 'replace', path: '/password', value: 'planted' },
      { op: 'add', path: '/devices/0/accessToken', value: 'planted' },
      { op: 'add', path: '/refreshToken/value', value: 'planted' },
      { op: 'add', path: '/tokens/-', value: 'planted' },
      { op: 'add', path: '/profile', value: { city: 'Riyadh', deep: [{ otp: 'planted' }] } },
      { op: 'test', path: '/password', value: 'planted' },
      { op: 'remove', path: '/password' },
      { op: 'copy', from: '/password', path: '/note' },
      { op: 'replace', path: '/name', value: 'Lina' },
    ];
    expect(out(doc, ops)).toBe('{"id":1,"name":"Lina","auth":{},"devices":[{}],"profile":{"city":"Riyadh","deep":[{}]}}');
    expect(out(doc, [{ op: 'replace', path: '', value: { id: 1, password: 'planted' } }])).toBe('{"id":1}');
  });

  it('a secret field the collection itself has is not copied or moved to another name; `session` counts for text only', () => {
    expect(out({ apiToken: 't-1' }, [{ op: 'copy', from: '/apiToken', path: '/note' }, { op: 'move', from: '/apiToken', path: '/other' }])).toBe('{"apiToken":"t-1"}');
    expect(out({ note: 'n' }, [{ op: 'copy', from: '/note', path: '/session' }])).toBe('{"note":"n"}');
    expect(out({ session: { title: 'Intro' } }, [{ op: 'replace', path: '/session/title', value: 'Outro' }])).toBe('{"session":{"title":"Outro"}}');
    expect(out({}, [{ op: 'remove', path: '/other' }])).toBe(409);
  });
});

// ------------------------------------------------------------------ the store

const PATCH_TYPE = 'application/json-patch+json';
const ex = (body: unknown, status = 200): MockExample => ({ name: String(status), status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
function endpoints(prefix = '/users', extra: Partial<MockEndpoint> = {}): MockEndpoint[] {
  const one = (method: string, p: string, examples: MockExample[] = []): MockEndpoint => ({
    key: `${method} ${p}`, method, name: `${method} ${p}`, folder: [], origin: 'https://api.test', examples, unresolved: [],
    path: p.split('/').filter(Boolean).map((s) => (s.startsWith(':') ? { param: s.slice(1) } : s)),
    ...(method === 'PATCH' ? extra : {}),
  });
  return [
    one('GET', prefix, [ex([{ id: 1, name: 'Sara', tags: ['a'], userId: 1 }, { id: 2, name: 'Omar', tags: [], userId: 1 }])]),
    one('POST', prefix), one('PATCH', `${prefix}/:id`), one('PUT', `${prefix}/:id`), one('GET', `${prefix}/:id`),
  ];
}
function storeOf(eps = endpoints()): ResourceStore {
  return new ResourceStore(detectResources(eps, {}).resources, eps);
}
function send(s: ResourceStore, ops: unknown, o: { id?: string; params?: Record<string, string>; resource?: string; type?: string; op?: 'patch' | 'replace' | 'create'; truncated?: true } = {}) {
  const a = s.handle({
    resource: o.resource ?? 'users', op: o.op ?? 'patch', params: { id: o.id ?? '1', ...o.params }, query: [], contentType: o.type ?? PATCH_TYPE,
    body: { text: typeof ops === 'string' ? ops : JSON.stringify(ops), ...(o.truncated ? { truncated: true } : {}) },
  });
  return { ...a, json: a.body ? (JSON.parse(a.body) as unknown) : undefined };
}

describe('the store', () => {
  it('answers and stores the patched record like any other PATCH, also with parameters on the type', () => {
    const s = storeOf();
    const a = send(s, [{ op: 'replace', path: '/name', value: 'Lina' }, { op: 'add', path: '/tags/-', value: 'b' }], { type: `${PATCH_TYPE.toUpperCase()}; charset=utf-8` });
    expect(a).toMatchObject({ status: 200, note: 'users: updated 1', itemId: '1' });
    expect(a.body).toBe('{"id":1,"name":"Lina","tags":["a","b"],"userId":1}');
    expect(s.changed).toBe(true);
    expect(s.items('users').items[0]).toEqual({ id: 1, name: 'Lina', tags: ['a', 'b'], userId: 1 });
    expect(s.dump().resources.users[0].records[0]).toEqual({ id: 1, name: 'Lina', tags: ['a', 'b'], userId: 1 });
    s.reset();
    expect(s.items('users').items[0]).toMatchObject({ name: 'Sara' });
    expect(s.changed).toBe(false);
  });

  it('all or nothing: when the last operation fails the record, the counters and the dirty mark stay as they were', () => {
    const s = storeOf();
    const before = JSON.stringify(s.items('users'));
    const a = send(s, [{ op: 'replace', path: '/name', value: 'Lina' }, { op: 'add', path: '/tags/0', value: 'b' }, { op: 'test', path: '/id', value: 7 }]);
    expect(a).toMatchObject({ status: 409, note: 'users: patch refused, operation 3: the test failed', itemId: '1' });
    expect(a.json).toEqual({ error: 'conflict', message: "The JSON Patch doesn't fit users 1 (operation 3: the test failed). Nothing was changed." });
    expect(JSON.stringify(s.items('users'))).toBe(before);
    expect(s.changed).toBe(false);
  });

  it('the id: changing or removing it is a 409; the same one written as text keeps its type', () => {
    const s = storeOf();
    for (const ops of [
      [{ op: 'replace', path: '/id', value: 9 }], [{ op: 'remove', path: '/id' }], [{ op: 'move', from: '/id', path: '/old' }],
      [{ op: 'replace', path: '', value: { name: 'x' } }], [{ op: 'replace', path: '/id', value: null }],
    ]) {
      expect(send(s, ops)).toMatchObject({ status: 409, note: 'users: patch refused, it changes the id' });
    }
    expect(s.changed).toBe(false);
    expect(send(s, [{ op: 'replace', path: '/id', value: '1' }, { op: 'copy', from: '/id', path: '/was' }]).body).toBe('{"id":1,"name":"Sara","tags":["a"],"userId":1,"was":"1"}');
  });

  it('400 / 404 / 413 / 415 / 507', () => {
    const s = storeOf();
    expect(send(s, [], { id: '99' }).status).toBe(404);
    expect(send(s, '').status).toBe(400);
    expect(send(s, '[{"op":').status).toBe(400);
    expect(send(s, { name: 'x' })).toMatchObject({ status: 400, note: 'users: patch refused, a JSON Patch is a list of operations' });
    expect(send(s, [], { truncated: true }).status).toBe(413);
    expect(send(s, [], { op: 'replace' }).status).toBe(415);
    expect(send(s, [], { op: 'create' }).status).toBe(415);
    expect(send(s, [{ op: 'add', path: '/big', value: 'x'.repeat(STORE_LIMITS.recordBytes) }]).status).toBe(507);
    expect(send(s, Array.from({ length: 40 }, () => ({ op: 'copy', from: '/tags', path: '/tags/-' }))).status).toBe(507);
    expect(s.changed).toBe(false);
    // a plain list is still no JSON object
    expect(send(s, [{ op: 'remove', path: '/name' }], { type: 'application/json' }).status).toBe(400);
  });

  it('nested: only a patch that works makes the parent its own; the scope field stays the URL\'s', () => {
    const s = storeOf([...endpoints('/users/:userId/orders')]);
    const at = { resource: 'users.orders', params: { userId: '7' } };
    expect(send(s, [{ op: 'test', path: '/name', value: 'x' }], at).status).toBe(409);
    expect(s.counts()).toEqual({ 'users.orders': 0 });
    expect(send(s, [{ op: 'replace', path: '/userId', value: 8 }, { op: 'replace', path: '/name', value: 'x' }], at).json).toMatchObject({ id: 1, name: 'x', userId: 7 });
    expect(s.counts()).toEqual({ 'users.orders': 2 });
  });

  it('writeOnly fields are never kept: operations on them are passed over, the rest applies', () => {
    const s = storeOf(endpoints('/users', { schemaHints: { writeOnly: ['plan'] } }));
    const a = send(s, [{ op: 'replace', path: '/plan', value: 'gold' }, { op: 'add', path: '/plan', value: 'gold' }, { op: 'replace', path: '/name', value: 'x' }]);
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ name: 'x' });
    expect(a.body).not.toContain('plan');
  });
});

// ------------------------------------------------------------------ the host (§22.6, §22.9)

describe('the host', () => {
  let core: MockCollectionsCore;
  let handlers: Map<string, RequestHandler>;
  let changes: string[];

  beforeEach(async () => {
    const files = new FakeFs();
    files.put(`${ROOT}/pubspec.yaml`, 'name: app');
    files.put(`${ROOT}/api/todo.postman_collection.json`, todoCollection());
    files.put(FILE, JSON.stringify({ version: 1, rules: [], collections: [{ id: 'todo', file: 'api/todo.postman_collection.json' }] }));
    const memento = new FakeMemento();
    const shared = new SharedRulesCore({ folders: () => [{ name: 'app', path: ROOT }], fs: files, validateRule: fakeValidateRule, memento });
    await shared.reload();
    handlers = new Map();
    changes = [];
    core = new MockCollectionsCore({
      links: () => shared.collectionLinks(),
      saveLinks: (folder, links) => shared.saveCollections(folder, links),
      primaryFolderPath: () => shared.primaryFolderPath(),
      writeWorkspaceFile: (folder, rel, text) => shared.writeWorkspaceFile(folder, rel, text),
      workspaceRoots: () => [ROOT],
      fs: files,
      memento,
      parsers: collectionParsers,
      newRuleId: () => 'rule_new',
      setHandler: (id, fn) => void (fn ? handlers.set(id, fn) : handlers.delete(id)),
      saveStore: (folder, collection, entry) => shared.saveStore(folder, collection, entry),
      onStoreChange: (_id, resource) => changes.push(resource ?? '*'),
    });
    await core.reload();
  });

  const URL_1 = 'http://api.todo.test/todos/1';
  const ruleFor = (method: string): Rule => findRule(compileRules(core.rules()), method, URL_1) as Rule;
  function call(method: string, body?: unknown, exchangeId = 'x1') {
    const rule = ruleFor(method);
    if (rule.action.kind !== 'handler') throw new Error('no handler rule');
    return handlers.get(rule.action.handlerId)!(
      { exchangeId, ruleId: rule.id, method, url: URL_1, headers: { 'content-type': PATCH_TYPE }, ...(body !== undefined ? { body: { text: JSON.stringify(body), encoding: 'utf8' as const } } : {}) },
      new AbortController().signal,
    ) as { status: number; body: string; note: string };
  }

  it('a patch through the handler changes the record, counts as one, and never keeps a password', () => {
    const a = call('PATCH', [{ op: 'add', path: '/password', value: 'planted-pw' }, { op: 'replace', path: '/title', value: 'Tea' }, { op: 'add', path: '/meta', value: { token: 'planted-pw', n: 1 } }]);
    expect(a.status).toBe(200);
    expect(JSON.parse(a.body)).toMatchObject({ id: 1, title: 'Tea', meta: { n: 1 } });
    expect(core.storeOpOf('x1')).toEqual({ resource: 'todos', op: 'patch', itemId: '1' });
    expect(changes).toEqual(['todos']);
    expect(core.storeStatus('todo')).toMatchObject({ changed: true });
    expect(call('GET').body).toBe(a.body);
    expect(a.body).not.toContain('planted-pw');
  });

  it('a chosen example of the endpoint still wins (§22.6)', async () => {
    expect(ruleFor('PATCH').action.kind).toBe('handler');
    await core.update('todo', { example: { endpoint: 'PATCH {{baseUrl}}/todos/:id', name: 'OK' } });
    expect(ruleFor('PATCH').action).toMatchObject({ kind: 'mock', status: 200 });
  });
});
