// CONTRACTS §28.1: asked for by the user, read only, and "missing" only when adb says so.
import { describe, expect, it } from 'vitest';
import { adbReverseState } from '../../src/adb';

const adb = (stdout: string | Error) => {
  const calls: { args: string[]; timeout: number }[] = [];
  const exec = async (_file: string, args: string[], timeout: number) => {
    calls.push({ args, timeout });
    if (stdout instanceof Error) throw stdout;
    return { stdout, stderr: '' };
  };
  return { calls, ask: (port = 8899) => adbReverseState(port, 'SERIAL', { exec, adbPath: '/sdk/adb' }) };
};

describe('adbReverseState', () => {
  it.each<[string, string | Error, 'ok' | 'missing' | undefined]>([
    ['ours', 'host-23 tcp:8899 tcp:8899\n', 'ok'],
    ['ours among others, Windows line ends', 'UsbFfs tcp:3000 tcp:3000\r\nUsbFfs tcp:8899 tcp:8899\r\n', 'ok'],
    ['none', '', 'missing'],
    ['only others, also with our port on the other side', 'host-23 tcp:3000 tcp:8899\nhost-23 tcp:88990 tcp:88990\n', 'missing'],
    ['somebody else leads our port elsewhere', 'host-23 tcp:8899 tcp:9000\n', undefined],
    ['the device is gone', new Error("device 'SERIAL' not found"), undefined],
  ])('%s', async (_name, stdout, want) => {
    const a = adb(stdout);
    expect(await a.ask()).toBe(want);
    expect(a.calls).toEqual([{ args: ['-s', 'SERIAL', 'reverse', '--list'], timeout: 2500 }]); // one question, nothing is set
  });

  it('no adb: nobody knows', async () => {
    expect(await adbReverseState(8899, 'SERIAL', { adbPath: null, exec: async () => Promise.reject(new Error('called')) })).toBeUndefined();
  });
});
