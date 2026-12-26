/**
 * Flutter's own structured errors for one session (CONTRACTS §26.2, docs/spikes/app-errors.md), vscode-free. In debug the
 * framework posts every build / layout / gesture error as a `Flutter.Error` event on the VM service's `Extension` stream;
 * the console shows the stack of the first one only.
 *
 * Runs on our own VM-service WebSocket (Dart-Code's adapter forwards neither the stream nor those events), whatever the
 * watcher's transport or the background-isolate setting is. `onSubscribed(true)` means that these errors really come to
 * us: we listen AND the app posts them (`ext.flutter.inspector.structuredErrors` is on; it is off in no-debug and profile
 * runs, and a tool can switch it). Anything that fails, or a lost connection, is `false`: the host then reads the console.
 *
 * The same connection says when the debugger has stopped the app (`Debug` stream): at an uncaught error, by default, and the app
 * tells of that error only after Continue. Without that stream (`onStopped` is never called) everything else works.
 */
import { stopKind, type VmTransport, type VmTransportEvent } from './transport';
import type { AppStop } from './types';

export interface FlutterErrorFeedDeps {
  /** Opens our own WebSocket to the session's VM service, subscribed to nothing. */
  connect(): Promise<VmTransport>;
  /** `extensionData` of a `Flutter.Error` event, as the app sent it. */
  onError(data: unknown): void;
  onSubscribed(on: boolean): void;
  /** The debugger has stopped an isolate of the app; undefined = all of them run. */
  onStopped?(why: AppStop | undefined): void;
  log(msg: string): void;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
}

export interface FlutterErrorFeed {
  start(): void;
  stop(): void;
}

export const STRUCTURED_ERRORS_RPC = 'ext.flutter.inspector.structuredErrors';
/** A lost or failed connection is tried again this many times per session. */
export const RECONNECT_MS = [1000, 2000, 4000] as const;
/** VM service / DDS: "Stream already subscribed". */
const ALREADY_SUBSCRIBED = 103;
const MAX_ISOLATES = 50;

function errText(e: unknown): string {
  return String((e as Error)?.message ?? e).slice(0, 160);
}

export function createFlutterErrorFeed(deps: FlutterErrorFeedDeps): FlutterErrorFeed {
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
  let started = false;
  let stopped = false;
  let on = false;
  let transport: VmTransport | undefined;
  let retry: unknown;
  let retries = 0;
  let tooLargeLogged = false;
  /** VM time of the last error passed on: DDS sends its history again to a new connection. */
  let lastAt = -Infinity;
  /** Isolates the debugger has stopped. */
  const stops = new Map<string, AppStop>();
  /** Isolates that are gone: in a browser the stop of one can be told after its end, and would never be taken back. */
  const gone = new Set<string>();
  let stoppedWhy: AppStop | undefined;

  function set(value: boolean): void {
    if (on === value) return;
    on = value;
    deps.onSubscribed(value);
  }

  function tellStops(): void {
    const all = [...stops.values()];
    const why = all.includes('exception') ? 'exception' : all[0];
    if (why === stoppedWhy) return;
    stoppedWhy = why;
    deps.onStopped?.(why);
  }

  /** Stopped before this connection was there. */
  async function askStop(t: VmTransport, isolateId: string): Promise<void> {
    const i = (await t.call('getIsolate', { isolateId }).catch(() => undefined)) as { pauseEvent?: { kind?: unknown } } | undefined;
    const why = stopKind(i?.pauseEvent?.kind);
    if (!why || t !== transport) return;
    stops.set(isolateId, why);
    tellStops();
  }

  /** Whether this isolate posts structured errors. No answer (no Flutter, profile mode, gone) changes nothing. */
  async function ask(t: VmTransport, isolateId: string): Promise<void> {
    try {
      const r = (await t.call(STRUCTURED_ERRORS_RPC, { isolateId })) as { enabled?: unknown } | undefined;
      if (t !== transport || (r?.enabled !== 'true' && r?.enabled !== 'false')) return;
      set(r.enabled === 'true');
    } catch {
      // not registered (yet)
    }
  }

  function onEvent(t: VmTransport, e: VmTransportEvent, replay: () => boolean): void {
    if (stopped || t !== transport) return;
    if (e.kind === 'flutter-error') {
      if (replay() && e.at !== undefined && e.at <= lastAt) return;
      if (e.at !== undefined && e.at > lastAt) lastAt = e.at;
      set(true); // an event is the best proof that they are on
      deps.onError(e.data);
    } else if (e.kind === 'flutter-error-too-large') {
      if (!tooLargeLogged) deps.log(`a Flutter error of ${Math.round(e.chars / 1024)} KB was left out (too large)`);
      tooLargeLogged = true;
    } else if (e.kind === 'extension-state') {
      if (e.rpc === STRUCTURED_ERRORS_RPC) set(e.value === true || e.value === 'true');
    } else if (e.kind === 'extension-added') {
      // Registered by every main isolate as it starts (launch, hot restart).
      if (e.rpc === STRUCTURED_ERRORS_RPC) void ask(t, e.isolateId);
    } else if (e.kind === 'stopped') {
      if (stops.size < MAX_ISOLATES && !gone.has(e.isolateId)) stops.set(e.isolateId, e.why);
      tellStops();
    } else if (e.kind === 'resumed' || e.kind === 'isolate-exit') {
      if (e.kind === 'isolate-exit') {
        gone.add(e.isolateId);
        if (gone.size > MAX_ISOLATES) gone.delete(gone.values().next().value as string);
      }
      if (stops.delete(e.isolateId)) tellStops();
    } else if (e.kind === 'closed') {
      transport = undefined;
      set(false);
      stops.clear();
      tellStops();
      again();
    }
  }

  function again(): void {
    if (stopped || retry !== undefined || retries >= RECONNECT_MS.length) return;
    retry = setT(() => {
      retry = undefined;
      void connect();
    }, RECONNECT_MS[retries++]);
    (retry as { unref?: () => void } | undefined)?.unref?.();
  }

  async function connect(): Promise<void> {
    let t: VmTransport;
    try {
      t = await deps.connect();
    } catch (e) {
      if (stopped) return;
      deps.log(`Flutter errors come from the console only for now (VM service WebSocket: ${errText(e)})`);
      again();
      return;
    }
    if (stopped) {
      t.close();
      return;
    }
    transport = t;
    const first = lastAt === -Infinity;
    let listening = false;
    t.onEvent((e) => onEvent(t, e, () => !first && !listening));
    try {
      // The Isolate stream first: it tells when the app registers the extension asked for below.
      for (const streamId of ['Isolate', 'Extension']) {
        await t.call('streamListen', { streamId }).catch((e: unknown) => {
          if ((e as { code?: unknown })?.code !== ALREADY_SUBSCRIBED && !/already subscribed/i.test(errText(e))) throw e;
        });
      }
      listening = true;
      await t.call('streamListen', { streamId: 'Debug' }).catch(() => undefined);
    } catch (e) {
      if (stopped || t !== transport) return; // closed meanwhile: handled there
      deps.log(`Flutter errors come from the console only (${errText(e)})`);
      transport = undefined;
      set(false);
      t.close();
      return;
    }
    // An app that is already running; one that starts later announces the extension.
    const vm = (await t.call('getVM').catch(() => undefined)) as { isolates?: { id?: unknown; isSystemIsolate?: unknown }[] } | undefined;
    for (const i of (Array.isArray(vm?.isolates) ? vm!.isolates : []).slice(0, MAX_ISOLATES)) {
      if (typeof i?.id !== 'string' || i.isSystemIsolate === true) continue;
      void ask(t, i.id);
      if (retries > 0) void askStop(t, i.id);
    }
  }

  return {
    start() {
      if (started || stopped) return;
      started = true;
      void connect();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (retry !== undefined) clearT(retry);
      retry = undefined;
      const t = transport;
      transport = undefined;
      set(false);
      stops.clear();
      tellStops();
      t?.close();
    },
  };
}
