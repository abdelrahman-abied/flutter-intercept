// CONTRACTS §26.2 / §26.3 on real output: the 16 cases of docs/spikes/app-errors.md, replayed in time through the service.
import { describe, expect, it } from 'vitest';
import type { AppError } from '../../src/errors';
import { appLine, loadCapture, startService } from './fixtures/errors/load';

/** The request that caused it; null = none did, or nothing says which. */
const EXPECT: Record<string, string | null> = {
  'cast-await': '/users/1',
  'cast-implicit-2-layers': '/orders/7',
  'cast-then': '/products/3',
  'parallel-one-bad': '/users/bad',
  'isolate-parse': '/users/iso',
  'html-500-format': '/broken/html',
  'dio-404': '/orders/missing',
  refused: '/refused',
  timeout: '/slow',
  'futurebuilder-data-null': null,
  'empty-list-in-build': '/items/empty',
  'null-field-in-build': '/items/nulltitle',
  'null-in-build-late': '/users/nocity',
  'unrelated-late-init': null,
  'unrelated-overflow': null,
  'unrelated-same-fn': null,
};

interface Row {
  name: string;
  error: AppError;
  link?: { url: string; confidence: string };
}

function replay(file: string, events: boolean): Row[] {
  const capture = loadCapture(file);
  const { clock, service, exchanges, logged } = startService({ sourceLine: appLine, appPackages: () => ['crash_app'] });
  exchanges.push(...capture.exchanges);
  service.sessionStarted('s');
  if (events) service.structured('s', true);
  const cases: [number, string][] = [];
  for (const [t, v, category] of capture.log) {
    clock.to(t);
    if (typeof v === 'object') {
      service.flutterError('s', v);
      continue;
    }
    const name = /@@CASE (\S+)/.exec(v)?.[1];
    if (name) cases.push([t, name]);
    service.console('s', category ? v : `${v}\n`, category === 'stderr' ? 'stderr' : 'stdout');
  }
  service.sessionEnded('s');
  clock.tick(5000);
  expect(logged).toEqual([]);
  expect(clock.waiting).toBe(0);
  return service.errors().map((error) => {
    const l = error.links[0];
    return {
      name: cases.filter(([t]) => t <= error.at).at(-1)?.[1] ?? '?',
      error,
      ...(l ? { link: { url: new URL(exchanges.find((e) => e.id === l.exchangeId)!.url).pathname, confidence: l.confidence } } : {}),
    };
  });
}

const show = (rows: Row[]) => rows.map((r) => `${r.name}: ${r.link ? `${r.link.confidence} ${r.link.url}` : 'none'}`);

/** 12 right ones, none for the FutureBuilder, and what the unrelated errors share with a request: a function, never more. */
const LINKED = Object.entries(EXPECT).map(([name, url]) => `${name}: ${url ? `likely ${url}` : 'none'}`);
const withPossible = (more: Record<string, string>) => LINKED.map((l) => l.replace(/^(\S+): .*/, (all, name: string) => (more[name] ? `${name}: ${more[name]}` : all)));

describe('app errors of the captures', () => {
  it('finds each of the 16 errors once, and the response behind 12 of the 13 network ones', () => {
    const rows = replay('android.json', true);
    expect(show(rows)).toEqual(withPossible({ 'unrelated-late-init': 'possible /noise/3', 'unrelated-same-fn': 'possible /users/ok3' }));
    expect(rows.every((r) => r.error.count === 1 && r.error.links.length <= 1)).toBe(true);
  });

  it('says in the evidence what the response has', () => {
    const evidence = Object.fromEntries(replay('android.json', true).map((r) => [r.name, r.error.links[0]?.evidence]));
    expect(evidence['cast-await']).toEqual([{ kind: 'value', path: 'name', expected: 'String', actual: 'Null' }, { kind: 'call', fn: 'Api.user' }]);
    expect(evidence['cast-implicit-2-layers']).toEqual([{ kind: 'value', path: 'total', expected: 'double', actual: 'int' }, { kind: 'call', fn: 'OrderRepo.order' }]);
    expect(evidence['cast-then']).toEqual([{ kind: 'value', path: 'tags[1]', expected: 'String', actual: 'int' }, { kind: 'call', fn: 'Api.productThen' }]);
    expect(evidence['isolate-parse']).toEqual([{ kind: 'value', path: 'name', expected: 'String', actual: 'int' }]);
    expect(evidence['html-500-format']).toEqual([{ kind: 'quote' }, { kind: 'call', fn: 'Api.user' }]);
    expect(evidence['dio-404']).toEqual([{ kind: 'http', detail: 'status', status: 404 }]);
    expect(evidence.timeout).toEqual([{ kind: 'http', detail: 'timeout' }]);
    expect(evidence['empty-list-in-build']).toEqual([{ kind: 'value', path: '$', actual: 'empty List' }, { kind: 'class', name: '_ItemsLoaderState' }]);
    expect(evidence['null-field-in-build']).toEqual([{ kind: 'value', path: '[0].title', expected: 'String', actual: 'Null' }, { kind: 'class', name: '_ItemsLoaderState' }]);
    expect(evidence['null-in-build-late']).toEqual([{ kind: 'value', path: 'address.city', actual: 'Null' }]);
  });

  it('reads the library, the widget and the app frame of a framework error', () => {
    const rows = replay('android.json', true);
    const of = (name: string) => rows.find((r) => r.name === name)!.error;
    expect(of('futurebuilder-data-null')).toMatchObject({ source: 'flutter', library: 'widgets library', widget: 'FutureBuilder<User>', message: 'Null check operator used on a null value', appFrame: 0 });
    expect(of('futurebuilder-data-null').frames[0]).toEqual({ fn: 'ProfileLoader.build.<anonymous closure>', uri: 'package:crash_app/main.dart', line: 23, column: 98 });
    expect(of('unrelated-overflow')).toMatchObject({ library: 'rendering library', widget: 'Row-[#32a16]', message: 'A RenderFlex overflowed by 4589 pixels on the right.' });
    expect(of('unrelated-overflow').appFrame).toBeUndefined();
    // no path of this machine, no frame of our own entry
    expect(JSON.stringify(rows)).not.toMatch(/file:|entry_lib__main|\/work\//);
  });

  it('finds the same with a request every 100 ms from the same functions', () => {
    const rows = replay('noise.json', true);
    expect(show(rows)).toEqual(
      // This FutureBuilder came too late, so the future's own error was uncaught as well: the first error again, from another response.
      withPossible({ 'cast-await': 'likely /users/fb', 'unrelated-late-init': 'possible /noise/3', 'unrelated-same-fn': 'possible /users/ok3' }),
    );
    expect(rows[0].error).toMatchObject({ count: 2, links: [{ confidence: 'likely' }, { confidence: 'likely' }] });
    const urls = loadCapture('noise.json').exchanges;
    expect(rows[0].error.links.map((l) => new URL(urls.find((e) => e.id === l.exchangeId)!.url).pathname)).toEqual(['/users/fb', '/users/1']);
  });

  it('reads the framework errors from the text of a run without debugging', () => {
    const rows = replay('dap-nodebug.json', false);
    // From the second framework error on there is no stack: the empty list is the only trace of one.
    expect(show(rows)).toEqual(
      withPossible({
        'empty-list-in-build': 'possible /items/empty',
        'null-field-in-build': 'none',
        'null-in-build-late': 'none',
        'unrelated-late-init': 'possible /noise/3',
        'unrelated-same-fn': 'possible /users/ok3',
      }),
    );
    expect(rows[9].error).toMatchObject({ source: 'flutter', library: 'widgets library', widget: 'FutureBuilder<User>', message: 'Null check operator used on a null value', appFrame: 0 });
    expect(rows[9].error.frames).toHaveLength(17);
    expect(rows[10].error).toMatchObject({ source: 'flutter', message: 'Bad state: No element', frames: [] });
  });

  it('takes the text when the VM service is read but the app sends no events, once', () => {
    const text = replay('dap-nodebug.json', true);
    expect(show(text)).toHaveLength(16);
  });
});
