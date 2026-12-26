// CONTRACTS §27.7: Bruno's YAML format (OpenCollection 1.x) — a folder with opencollection.yml, or everything in one file.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { brunoLimits, parseBruno, type BrunoFile } from '../../src/mocks/bruno';
import { detectFormat } from '../../src/mocks/detect';
import { mergeCollectionVars, parsePostmanEnvironment } from '../../src/mocks/environment';
import { openCollectionKind, parseOpenCollectionDoc } from '../../src/mocks/openCollection';
import { parsePostman, postmanCollectionVariables } from '../../src/mocks/postman';
import { COLLECTION_LIMITS, type MockEndpoint } from '../../src/mocks/types';
import { parseYaml } from '../../src/mocks/yaml';
import { TIME_SCALE } from './timing';

const fixtures = path.join(__dirname, '..', 'fixtures', 'collections');
const read = (name: string): string => fs.readFileSync(path.join(fixtures, name), 'utf8');

function readFolder(dir: string): BrunoFile[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .map((p) => ({ path: path.relative(fixtures, p).split(path.sep).join('/'), text: fs.readFileSync(p, 'utf8') }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}
const load = (text: string): unknown => parseYaml(text, 'x').value;
const shopFiles = readFolder(path.join(fixtures, 'shop-opencollection'));

/** The fixture's folder in one file, as Bruno's "Export as a single file" writes it. */
function bundle(): Record<string, unknown> {
  const root = 'shop-opencollection/';
  const docs = new Map(shopFiles.map((f) => [f.path.slice(root.length), load(f.text) as Record<string, unknown>]));
  const itemsOf = (dir: string): unknown[] => {
    const out: unknown[] = [];
    const seen = new Set<string>();
    for (const [p, doc] of docs) {
      if (!p.startsWith(dir) || p === 'opencollection.yml' || p.startsWith('environments/')) continue;
      const rest = p.slice(dir.length);
      if (!rest.includes('/')) {
        if (rest !== 'folder.yml') out.push(doc);
      } else if (!seen.has(rest.split('/')[0])) {
        const sub = `${dir}${rest.split('/')[0]}/`;
        seen.add(rest.split('/')[0]);
        out.push({ ...docs.get(`${sub}folder.yml`), items: itemsOf(sub) });
      }
    }
    return out;
  };
  return { ...docs.get('opencollection.yml'), config: { environments: [docs.get('environments/dev.yml'), docs.get('environments/staging.yml')] }, items: itemsOf(''), bundled: true };
}

function postmanShop() {
  const collection = JSON.parse(read('shop.postman_collection.json'));
  const env = JSON.parse(read('shop.postman_environment.json'));
  return parsePostman(collection, mergeCollectionVars({}, parsePostmanEnvironment(env).values, postmanCollectionVariables(collection)));
}

const shape = (e: MockEndpoint) => ({
  key: e.key,
  method: e.method,
  name: e.name,
  folder: e.folder,
  origin: e.origin,
  path: e.path,
  unresolved: e.unresolved,
  queryParams: e.queryParams,
  requestBody: e.requestBody,
  auth: e.auth,
  examples: e.examples.map((x) => ({ name: x.name, status: x.status, headers: x.headers, body: x.body, query: x.query, request: x.request })),
});

const ROOT_YML = 'opencollection: "1.0.0"\ninfo:\n  name: C\n';
const get = (url: string, more = ''): string => `info:\n  name: R\n  type: http\nhttp:\n  method: GET\n  url: ${url}\n${more}`;
/** A collection of the given files (path → text). */
const folder = (files: Record<string, string>, root = ROOT_YML): BrunoFile[] => [{ path: 'c/opencollection.yml', text: root }, ...Object.entries(files).map(([p, text]) => ({ path: `c/${p}`, text }))];
const parseFolder = (files: Record<string, string>, opts = {}, root = ROOT_YML) => parseBruno(folder(files, root), opts);
const http = (url: unknown, more: Record<string, unknown> = {}, info: Record<string, unknown> = {}) => ({ info: { name: 'R', type: 'http', ...info }, http: { method: 'GET', url, ...more } });
/** The URL as written, without its server. */
const at = (e: MockEndpoint): string => e.key.slice(e.method.length + 1).replace(/^https:\/\/\w+\.example/, '');
const parseItems = (items: unknown, more: Record<string, unknown> = {}, opts = {}) => parseOpenCollectionDoc({ opencollection: '1.0.0', info: { name: 'C' }, items, bundled: true, ...more }, opts);

describe('the shop fixture', () => {
  // Bruno writes "No Auth" by leaving `auth` out, which a hand-written file may also do: nothing is claimed then
  const expected = postmanShop().endpoints.map(shape).map((e) => ({ ...e, auth: e.auth === 'none' ? undefined : e.auth }));
  const parsed = parseBruno(shopFiles, { environment: 'dev' });

  it('a folder gives exactly the Postman shop collection: endpoints, examples, query and request bodies, auth, variables', () => {
    expect(parsed).toMatchObject({ format: 'bruno', name: 'Shop API', problems: [], environments: ['dev', 'staging'] });
    expect(expected.filter((e) => e.auth === 'declared').length).toBeGreaterThan(5);
    expect(parsed.endpoints.map(shape)).toEqual(expected);
    expect(parsed.variables).toEqual([{ name: 'baseUrl', from: 'environment' }, { name: 'apiVersion', from: 'collection' }, { name: 'orderId' }, { name: 'analyticsHost' }]);
  });

  it('the same collection in one file gives the same', () => {
    const doc = bundle();
    expect(detectFormat(doc)).toEqual({ format: 'bruno' });
    const one = parseOpenCollectionDoc(doc, { environment: 'dev' });
    expect(one).toMatchObject({ name: 'Shop API', problems: [], environments: ['dev', 'staging'] });
    expect(one.endpoints.map(shape)).toEqual(expected);
    expect(one.variables).toEqual(parsed.variables);
    // also when that file is the opencollection.yml of a folder: nothing next to it is read
    const inFolder = parseBruno([{ path: 'x/opencollection.yml', text: JSON.stringify(doc) }, { path: 'x/other.yml', text: get('https://evil.example/x') }], { environment: 'dev' });
    expect(inFolder.endpoints.map(shape)).toEqual(expected);
    expect(inFolder.problems).toEqual([]);
  });

  it('never puts auth values, header values, scripts or environment values in the result', () => {
    for (const json of [JSON.stringify(parsed), JSON.stringify(parseOpenCollectionDoc(bundle(), { environment: 'dev' }))]) {
      for (const secret of ['refresh-token-literal', 'live-key-123', 'literal-in-header', 'Date.now', 'https://api.shop.example/', 'stats.shop.example']) expect(json).not.toContain(secret);
    }
  });

  it('the environment by name, with what it extends; the link variables win', () => {
    expect(parseBruno(shopFiles).endpoints[0].unresolved).toEqual(['baseUrl']);
    expect(parseBruno(shopFiles, { environment: 'staging' }).endpoints[0].origin).toBe('https://staging.shop.example');
    const linked = parseBruno(shopFiles, { environment: 'dev', variables: { baseUrl: 'http://localhost:3000' } });
    expect(linked.endpoints[0].origin).toBe('http://localhost:3000');
    expect(linked.variables[0]).toEqual({ name: 'baseUrl', from: 'link' });
    expect(parseBruno(shopFiles, { environment: 'prod' }).problems).toEqual(['Environment "prod" is not in the collection']);
  });

  it('reads only .yml files inside the collection, not hidden, ignored or outside ones', () => {
    const evil = get('https://evil.example/x');
    const r = parseBruno(
      [
        ...shopFiles.map((f) => ({ ...f, path: f.path.replace(/\//g, '\\') })),
        ...['shop-opencollection/.env', 'shop-opencollection/.hidden/x.yml', 'shop-opencollection/node_modules/x.yml', 'shop-opencollection/x.yaml', 'shop-opencollection/x.bru', 'other/x.yml'].map((p) => ({ path: p, text: evil })),
      ],
      { environment: 'dev' },
    );
    expect(r.endpoints.map(shape)).toEqual(expected);
    expect(r.problems).toEqual([]);
  });
});

describe('which files are the collection', () => {
  it('opencollection.yml wins over a bruno.json next to it; the shallowest root file is the root', () => {
    const files = [
      { path: 'c/bruno.json', text: '{"version":"1","name":"Old","type":"collection"}' },
      { path: 'c/old.bru', text: 'get {\n  url: https://old.example/x\n}\n' },
      { path: 'c/new.yml', text: get('https://new.example/x') },
      { path: 'c/opencollection.yml', text: ROOT_YML },
      { path: 'c/sub/opencollection.yml', text: 'opencollection: "1.0.0"\ninfo:\n  name: Nested\n' },
      { path: 'c/sub/in.yml', text: get('https://new.example/in') },
    ];
    for (const list of [files, [...files].reverse()]) {
      const r = parseBruno(list);
      expect(r.name).toBe('C');
      expect(r.endpoints.map((e) => e.key).sort()).toEqual(['GET https://new.example/in', 'GET https://new.example/x']);
      expect(r.problems).toEqual([]);
    }
  });

  it('what is not a request is told once, not read: other YAML files, scripts, gRPC, WebSocket, mocks/', () => {
    const r = parseFolder({
      'a.yml': get('https://x.example/a'),
      'docker-compose.yml': 'services:\n  db:\n    image: postgres\n',
      'traefik.yml': 'http:\n  routers: {}\n',
      'list.yml': '- 1\n',
      'empty.yml': '',
      'helpers.yml': 'type: script\nscript: planted()\n',
      'g.yml': 'info: { name: G, type: grpc }\ngrpc: { url: "x:1" }\n',
      'w.yml': 'info: { name: W, type: websocket }\nwebsocket: { url: "ws://x.example" }\n',
      'mocks/m.yml': get('https://x.example/mock'),
      'mocks/n.yml': get('https://x.example/mock2'),
      'sub/mocks/ok.yml': get('https://x.example/sub'),
      'broken.yml': 'info: [\nplanted-secret',
    });
    expect(r.endpoints.map(at)).toEqual(['/a', '/sub']);
    expect(r.problems).toHaveLength(4);
    const text = r.problems.join('\n');
    expect(text).toMatch(/^broken\.yml line \d+.*\(skipped\)$/m);
    expect(text).toContain("The mocks folder holds the data of Bruno's own mock server (not read)");
    expect(text).toContain('2 gRPC or WebSocket requests skipped (HTTP only)');
    expect(text).toContain('4 items are not HTTP requests (skipped), "docker-compose.yml" is one');
    expect(JSON.stringify(r)).not.toContain('planted');
  });

  it('ignored folders, the folder name when the root file has none, another version, a broken root file', () => {
    const r = parseFolder({ 'docs/a.yml': get('https://x.example/docs'), 'b.yml': get('https://x.example/b') }, {}, 'opencollection: 2.0.0\nextensions:\n  bruno:\n    ignore: [docs/, 7]\n');
    expect(r.name).toBe('c');
    expect(r.endpoints.map(at)).toEqual(['/b']);
    expect(r.problems).toEqual(['OpenCollection version "2.0.0" is read as 1.x']);
    const broken = parseFolder({ 'b.yml': get('https://x.example/b') }, {}, 'a: [');
    expect(broken.endpoints).toHaveLength(1);
    expect(broken.problems).toEqual([expect.stringMatching(/^opencollection\.yml line .*\(skipped\)$/)]);
  });

  it('detectFormat: one file is Bruno, the root file of a folder gets a pointer, OpenAPI and Postman stay what they are', () => {
    expect(detectFormat({ opencollection: '1.0.0', info: { name: 'x' }, items: [] })).toEqual({ format: 'bruno' });
    expect(detectFormat({ opencollection: '1.0.0', bundled: true })).toEqual({ format: 'bruno' });
    expect(detectFormat(load(ROOT_YML)).problem).toMatch(/link the file named opencollection\.yml itself/);
    expect(openCollectionKind({ info: {}, items: [] })).toBeUndefined();
    expect(openCollectionKind(Object.create({ opencollection: '1' }))).toBeUndefined();
    expect(detectFormat({ openapi: '3.0.0', info: { title: 'x' } })).toEqual({ format: 'openapi' });
    expect(detectFormat({ info: { name: 'x' }, items: [] }).problem).toContain('opencollection.yml');
  });
});

describe('requests and examples', () => {
  const one = (req: unknown) => parseItems([req]);

  it('params, disabled entries, body variants, form bodies, a missing method, GraphQL', () => {
    const r = parseItems([
      http('https://x.example/a/:id?z=1', { params: [{ name: 'id', value: '7', type: 'path' }, { name: 'q', value: 'a b', type: 'query' }, { name: 'off', value: '1', type: 'query', disabled: true }] }),
      http('https://x.example/variants', {
        method: 'post',
        body: [{ title: 'A', body: { type: 'json', data: '{"a":1}' } }, { title: 'B', selected: true, body: { type: 'json', data: '{"b":1}' } }],
      }),
      http('https://x.example/form', { method: 'POST', body: { type: 'form-urlencoded', data: [{ name: 'user', value: 'x' }, { name: 'gone', value: 'y', disabled: true }] } }),
      { info: { name: 'No method', type: 'http' }, http: { url: 'https://x.example/plain' } },
      { info: { name: 'Search', type: 'graphql' }, graphql: { url: 'https://x.example/graphql', body: { query: '{ a }' } } },
      http('https://x.example/xml', { method: 'PUT', body: { type: 'xml', data: '<a/>' } }),
    ]);
    expect(r.problems).toEqual([]);
    expect(r.endpoints.map((e) => `${e.method} ${at(e)}`)).toEqual(['GET /a/:id', 'POST /variants', 'POST /form', 'GET /plain', 'POST /graphql', 'PUT /xml']);
    expect(r.endpoints[0].queryParams).toEqual(['q', 'off']); // names only, the disabled ones too: as for `.bru`
    expect(r.endpoints[1].requestBody?.body).toBe('{"b":1}');
    expect(r.endpoints[2].requestBody).toMatchObject({ contentType: expect.stringContaining('urlencoded'), body: expect.stringMatching(/^user=x$/) });
    expect(r.endpoints[4].requestBody).toBeUndefined();
  });

  it('examples: status as text or missing, languages, binary and non-text bodies, more than 20', () => {
    const ex = (name: string, response: unknown) => ({ name, response });
    const r = one({
      ...http('https://x.example/a'),
      examples: [
        ex('Text status', { status: '404', body: { type: 'json', data: '{"e":1}' } }),
        ex('No status', { body: { type: 'text', data: 'ok' } }),
        ex('Number', { status: 200, body: { type: 'json', data: 5 } }),
        ex('Picture', { status: 200, body: { type: 'binary', data: 'AAAA' } }),
        ex('Object', { status: 200, body: { type: 'json', data: { planted: 1 } } }),
        ex('Bad', { status: 'planted' }),
        'nonsense',
        { response: null },
      ],
    });
    expect(r.endpoints[0].examples.map((e) => [e.name, e.status, e.body])).toEqual([
      ['Text status', 404, '{"e":1}'],
      ['No status', 200, 'ok'],
      ['Number', 200, '5'],
      ['Object', 200, ''],
      ['Bad', 200, ''],
      ['Example 8', 200, ''],
    ]);
    expect(r.endpoints[0].examples[0].headers['content-type']).toMatch(/json/);
    expect(r.problems).toEqual([
      'Request "R" example "Picture": a binary body is not supported (skipped)',
      'Request "R" example "Object": its body is not text (left empty)',
      expect.stringMatching(/example "Bad"/),
    ]);
    expect(JSON.stringify(r)).not.toContain('planted');
    const many = one({ ...http('https://x.example/a'), examples: Array.from({ length: 25 }, (_, i) => ex(`E${i}`, { status: 200 })) });
    expect(many.endpoints[0].examples).toHaveLength(20);
    expect(many.problems).toEqual(['Request "R": has more than 20 examples; only the first 20 were kept']);
  });

  it('order by seq (folders too), then as in the file; auth is inherited through folders and stops where it is left out', () => {
    const bearer = { type: 'bearer', token: 'planted-token' };
    const req = (name: string, more = {}, seq?: number) => http(`https://x.example/${name}`, more, seq === undefined ? {} : { seq });
    const r = parseItems(
      [
        req('last'),
        req('second', { auth: 'inherit' }, 2),
        { info: { name: 'Inherits', type: 'folder', seq: 3 }, request: { auth: 'inherit' }, items: [req('in', { auth: 'inherit' })] },
        { info: { name: 'Stops', type: 'folder', seq: 4 }, items: [req('stopped', { auth: 'inherit' }), req('own', { auth: { type: 'basic', password: 'planted-pw' } })] },
        req('first', { auth: 'none' }, 1),
      ],
      { request: { auth: bearer } },
    );
    expect(r.endpoints.map((e) => [at(e), e.folder, e.auth])).toEqual([
      ['/first', [], 'none'],
      ['/second', [], 'declared'],
      ['/in', ['Inherits'], 'declared'],
      ['/stopped', ['Stops'], undefined],
      ['/own', ['Stops'], 'declared'],
      ['/last', [], undefined],
    ]);
    expect(JSON.stringify(r)).not.toContain('planted');
    // a folder without a folder.yml says nothing: inherited through
    const f = parseFolder({ 'sub/a.yml': get('https://x.example/a', '  auth: inherit\n') }, {}, `${ROOT_YML}request:\n  auth:\n    type: bearer\n`);
    expect(f.endpoints[0]).toMatchObject({ folder: ['sub'], auth: 'declared' });
  });
});

describe('variables and environments', () => {
  const env = (name: string, variables: unknown[], more = {}) => ({ name, variables, ...more });
  const origin = (environments: unknown[], environment?: string, variables: unknown[] = []) => {
    const r = parseItems([http('{{base}}/x')], { config: { environments }, request: { variables } }, environment === undefined ? {} : { environment });
    return { origin: r.endpoints[0].origin, unresolved: r.endpoints[0].unresolved, problems: r.problems, environments: r.environments };
  };

  it('values: text, typed, variants, one using another; disabled ones and the second of a name are not used', () => {
    const v = (value: unknown, more = {}) => ({ name: 'base', value, ...more });
    expect(origin([], undefined, [v('https://a.example')]).origin).toBe('https://a.example');
    expect(origin([], undefined, [v({ type: 'string', data: 'https://b.example' })]).origin).toBe('https://b.example');
    expect(origin([], undefined, [v([{ title: 'x', value: 'https://c.example' }, { title: 'y', selected: true, value: { type: 'string', data: 'https://d.example' } }])]).origin).toBe('https://d.example');
    expect(origin([], undefined, [v('https://off.example', { disabled: true }), v('https://e.example'), v('https://f.example')]).origin).toBe('https://e.example');
    expect(origin([], undefined, [{ name: 'host', value: 'g.example' }, v('https://{{host}}')]).origin).toBe('https://g.example');
  });

  it('extends: nearest value wins, a secret hides what is inherited, a missing or circular parent is told', () => {
    const list = [
      env('base', [{ name: 'base', value: 'https://base.example' }]),
      env('mid', [{ name: 'other', value: 'x' }], { extends: 'base' }),
      env('own', [{ name: 'base', value: 'https://own.example' }], { extends: 'mid' }),
      env('off', [{ name: 'base', value: 'https://off.example', disabled: true }], { extends: 'mid' }),
      env('hidden', [{ name: 'base', secret: true, value: 'https://planted.example' }], { extends: 'mid' }),
      env('lost', [{ name: 'base', value: 'https://lost.example' }], { extends: 'gone' }),
      env('loop1', [{ name: 'base', value: 'https://loop.example' }], { extends: 'loop2' }),
      env('loop2', [], { extends: 'loop1' }),
    ];
    expect(origin(list, 'mid')).toMatchObject({ origin: 'https://base.example', problems: [] });
    expect(origin(list, 'own').origin).toBe('https://own.example');
    expect(origin(list, 'off').origin).toBe('https://base.example');
    const hidden = origin(list, 'hidden');
    expect(hidden.unresolved).toEqual(['base']);
    expect(JSON.stringify(hidden)).not.toContain('planted');
    expect(origin(list, 'lost')).toMatchObject({ origin: 'https://lost.example', problems: ['Environment "lost" extends "gone", which is not in the collection (ignored)'] });
    expect(origin(list, 'loop1')).toMatchObject({ origin: 'https://loop.example', problems: ['Environment "loop1" extends itself (ignored)'] });
    expect(origin(list, 'mid').environments).toHaveLength(8);
  });

  it('the environment name is the file name in a folder; `__proto__` is a name like any other', () => {
    const files = { 'a.yml': get('"{{base}}/x"'), 'environments/File.yml': 'name: Inside\nvariables:\n  - name: base\n    value: https://file.example\n  - name: __proto__\n    value: x\n' };
    expect(parseFolder(files).environments).toEqual(['File']);
    expect(parseFolder(files, { environment: 'File' }).endpoints[0].origin).toBe('https://file.example');
    expect(parseItems([http('{{__proto__}}{{constructor}}/x')]).endpoints[0].unresolved).toEqual(expect.arrayContaining(['__proto__', 'constructor']));
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('hostile input', () => {
  it('any value of any type anywhere: never throws, always a result', () => {
    const junk = [null, 0, NaN, '', 'x', true, [], {}, [[]], [null], { a: 1 }, Object.create(null), new Date(0)];
    for (const j of junk) {
      expect(parseOpenCollectionDoc(j).format).toBe('bruno');
      for (const doc of [
        { opencollection: j, info: j, items: j, request: j, config: j, extensions: j },
        { opencollection: '1', items: [j, { info: j, http: j }, { info: { type: 'http', name: j, seq: j }, http: { method: j, url: j, params: j, body: j, auth: j }, examples: j }] },
        { opencollection: '1', items: [{ ...http('https://x.example/a', { params: [j], body: { type: 'form-urlencoded', data: [j, { name: j, value: j }] } }), examples: [j, { name: j, request: j, response: j }, { name: 'e', request: { url: j, body: j }, response: { status: j, headers: [j, { name: j, value: j }], body: { type: j, data: j } } }] }] },
        { opencollection: '1', items: [{ info: { type: 'folder', name: j, seq: j }, request: j, items: j }], config: { environments: [j, { name: j, variables: j }, { name: 'e', extends: j, variables: [j, { name: j, value: j }, { name: 'v', value: [j] }] }] }, request: { variables: j, auth: j } },
      ]) {
        const r = parseOpenCollectionDoc(doc, { environment: 'e' });
        expect(r.format).toBe('bruno');
        expect(r.problems).not.toContain('Bruno collection could not be read');
      }
      expect(parseBruno([{ path: 'opencollection.yml', text: j as string }, null as unknown as BrunoFile]).format).toBe('bruno');
    }
  });

  it('aliases: a document that contains itself, and a small file that unfolds into millions of items, stop in time', () => {
    const self = parseYaml('opencollection: "1.0.0"\nbundled: true\nitems: &i\n  - { info: { name: F, type: folder }, items: *i }\n  - { info: { name: R, type: http }, http: { method: GET, url: https://x.example/a } }\n', 'x').value;
    const t0 = performance.now();
    const loop = parseOpenCollectionDoc(self);
    expect(loop.endpoints.length).toBeGreaterThan(0);
    expect(loop.problems.join('\n')).toMatch(/deeper than 32 levels \(not read\)/);
    const wide = ['opencollection: "1.0.0"', 'bundled: true', 'x0: &a0 [{ info: { name: R, type: nothing } }]'];
    for (let i = 1; i <= 9; i++) wide.push(`x${i}: &a${i} [${Array.from({ length: 10 }, () => `{ info: { type: folder }, items: *a${i - 1} }`).join(', ')}]`);
    wide.push('items: *a9');
    const r = parseOpenCollectionDoc(parseYaml(wide.join('\n'), 'x').value);
    expect(r.problems.join('\n')).toMatch(/document walk exceeded 200000 values; stopped/);
    expect(r.problems.length).toBeLessThan(10);
    expect(performance.now() - t0).toBeLessThan(5000 * TIME_SCALE);
  });

  it('the same long text used again and again counts each time (20 MB in all)', () => {
    const big = 'x'.repeat(4 * 1024 * 1024);
    const items = Array.from({ length: 40 }, (_, i) => ({ ...http(`https://x.example/${i}`), examples: [{ name: 'e', response: { status: 200, body: { type: 'text', data: big } } }] }));
    const r = parseItems(items);
    const kept = r.endpoints.reduce((n, e) => n + (e.examples[0]?.body.length ?? 0), 0);
    expect(kept).toBeLessThanOrEqual(brunoLimits.totalBytes);
    expect(kept).toBeGreaterThan(0);
    expect(r.problems.filter((p) => /more than 20 MB of text/.test(p))).toHaveLength(1);
  });

  it('limits: endpoints, folder depth, URL length, long names, control characters and URL credentials in problem lines', () => {
    const many = parseItems(Array.from({ length: COLLECTION_LIMITS.endpoints + 50 }, (_, i) => http(`https://x.example/${i}`)));
    expect(many.endpoints).toHaveLength(COLLECTION_LIMITS.endpoints);
    expect(many.problems.join('\n')).toMatch(/2000/);
    let deep: unknown = [http('https://x.example/deep')];
    for (let i = 0; i < 40; i++) deep = [{ info: { name: `F${i}`, type: 'folder' }, items: deep }];
    const d = parseItems(deep);
    expect(d.endpoints).toEqual([]);
    expect(d.problems).toEqual(['Folder "F7" is deeper than 32 levels (not read)']);
    const long = parseItems([http(`https://x.example/${'a'.repeat(9000)}`), http('', {}, { name: 'https://u:planted@x.example\n‮x' }), http('https://x.example/ok', { method: 'G E T' })]);
    expect(long.endpoints).toEqual([]);
    expect(long.problems).toHaveLength(3);
    for (const p of long.problems) {
      expect(p.length).toBeLessThanOrEqual(300);
      expect(p).not.toMatch(/[\r\n\t‪-‮⁦-⁩]|planted/);
    }
  });

  it('a folder of 2 000 files is read in time', () => {
    const files = folder(Object.fromEntries(Array.from({ length: 1999 }, (_, i) => [`f${i % 20}/r${i}.yml`, get(`https://x.example/${i}`, 'examples:\n  - name: OK\n    response:\n      status: 200\n      body:\n        type: json\n        data: "{}"\n')])));
    const t0 = performance.now();
    const r = parseBruno(files);
    expect(r.endpoints).toHaveLength(1999);
    expect(r.problems).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(3000 * TIME_SCALE);
  });
});
