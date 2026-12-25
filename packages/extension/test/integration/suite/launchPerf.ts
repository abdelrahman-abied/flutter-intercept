/**
 * Launch timing (FI_SUITE=launch, CONTRACTS §25.7, docs/PERF-7.md): F5 → the app's first request, with and without
 * interception, on the macOS desktop device (no phone, emulator or simulator is touched).
 *
 * The clock runs from `startDebugging` to the moment the request reaches the test's own origin server, so both modes are
 * measured the same way. Each mode keeps its defines and entry from run to run, as in daily use; the first run after a
 * change of mode builds again and is not counted. The modes take turns, two counted runs each: with one long block per
 * mode, a machine that got busier or calmer meanwhile was counted as the cost (or gain) of interception. The fastest run
 * of each mode is printed too: other programs only ever add time, so on a busy machine it says more than the median.
 *
 * `FI_LAUNCH_RUNS` = counted runs per mode (default 6, rounded up to an even number).
 */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { activateBoth, freePort, registerOutputTracker, RunOutcome, runSession, sleep } from './helpers';

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};

/** The extension's own log lines about launches (its output channel's file in the throwaway profile). */
function launchLog(): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 7) walk(p, depth + 1);
      else if (e.isFile() && /Flutter Intercept.*\.log$/.test(e.name)) out.push(...fs.readFileSync(p, 'utf8').split('\n').filter((l) => /launch prepared|first request|gRPC hook off/.test(l)));
    }
  };
  for (const d of fs.readdirSync(os.tmpdir())) if (d.startsWith('fi-ud-')) try { walk(path.join(os.tmpdir(), d, 'logs'), 0); } catch { /* another run's profile */ }
  return out;
}

export async function runLaunchPerfSuite(): Promise<RunOutcome[]> {
  const turns = Math.max(1, Math.ceil(Number(process.env.FI_LAUNCH_RUNS || '6') / 2));
  registerOutputTracker();
  let hitAt = 0;
  const origin = http.createServer((_req, res) => {
    hitAt ||= performance.now();
    res.end('ok');
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(origin.address() as AddressInfo).port}/first`;
  const { api } = await activateBoth();
  const cfg = vscode.workspace.getConfiguration('flutterIntercept');
  await cfg.update('port', await freePort(), vscode.ConfigurationTarget.Global);
  const folder = vscode.workspace.workspaceFolders![0];
  await sleep(10_000); // the Flutter daemon finds the macOS device
  const results: RunOutcome[] = [];
  const times = { on: [] as number[], off: [] as number[] };

  async function block(mode: 'on' | 'off', runs: number) {
    await cfg.update('enabled', mode === 'on', vscode.ConfigurationTarget.Global);
    await sleep(500);
    for (let i = 0; i <= runs; i++) {
      const name = `FI-L ${mode} ${i ? `#${times[mode].length + 1}` : 'build'}`;
      const out: RunOutcome = { name, output: '', proxyHits: [], failures: [], ms: 0 };
      try {
        const before = api.getExchanges().length;
        hitAt = 0;
        const t0 = performance.now();
        const { session, output } = await runSession(folder, { type: 'dart', request: 'launch', name, program: 'lib/main.dart', deviceId: 'macos', suppressPrompts: true, toolArgs: [`--dart-define=FIXTURE_URL=${url}`] }, { timeoutMs: 300_000 });
        out.ms = hitAt ? Math.round(hitAt - t0) : 0;
        out.finalProgram = session.configuration.program;
        if (!hitAt) out.failures.push(`no request reached the origin; output ${JSON.stringify(output.slice(-600))}`);
        const seen = api.getExchanges().length - before;
        if ((mode === 'on') !== seen > 0) out.failures.push(`${seen} request(s) recorded with interception ${mode}`);
        if (i && !out.failures.length) times[mode].push(out.ms);
      } catch (e) {
        out.failures.push(`exception: ${(e as Error).message}`);
      }
      results.push(out);
      console.log(`[launch] ${out.failures.length ? 'FAIL' : 'ok  '} ${name}: ${out.ms} ms${out.failures.length ? ` ${out.failures.join('; ')}` : ''}`);
      await sleep(1500);
    }
  }

  for (let i = 0; i < turns; i++) {
    await block('off', 2);
    await block('on', 2);
  }
  origin.close();
  for (const l of launchLog()) console.log(`[launch] log: ${l}`);
  for (const m of ['off', 'on'] as const) console.log(`[launch] ${m}: median ${median(times[m])} ms, fastest ${Math.min(...times[m])} ms of ${times[m].join(', ')}`);
  console.log(`[launch] difference: median ${median(times.on) - median(times.off)} ms, fastest ${Math.min(...times.on) - Math.min(...times.off)} ms`);
  return results;
}
