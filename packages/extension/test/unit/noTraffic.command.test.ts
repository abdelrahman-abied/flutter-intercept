// CONTRACTS §28.1: the command "Why Is There No Traffic?".
import * as fs from 'fs';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ message: vi.fn(), error: vi.fn(), pick: vi.fn() }));
vi.mock('vscode', () => ({
  ProgressLocation: { Window: 10 },
  window: { withProgress: (_o: unknown, task: () => unknown) => task(), showInformationMessage: ui.message, showErrorMessage: ui.error, showQuickPick: ui.pick },
}));

import type { NoTrafficAnswer } from '../../src/ui/protocol';
import { GUIDE_URL, pickApp, showNoTraffic } from '../../src/ui/noTraffic';

const off: NoTrafficAnswer = { reason: 'off', certain: true, text: 'It is turned off.', fix: 'Turn it on.', action: 'turn-on' };
const filtered: NoTrafficAnswer = { reason: 'filtered', certain: false, text: 'A filter may hide them.', action: 'clear-filters' };
const start = async (answers: NoTrafficAnswer[], click?: string) => {
  ui.message.mockResolvedValueOnce(click);
  const c = { whyNoTraffic: vi.fn(async () => answers), noTrafficAction: vi.fn(async () => undefined) };
  const open = vi.fn(async () => undefined);
  await showNoTraffic(c, open);
  return { c, open };
};
beforeEach(() => void vi.clearAllMocks());

describe('the command', () => {
  it('every answer with its fix, "Maybe" where it is one, and the app it is about', async () => {
    const { c, open } = await start([off, { ...filtered, app: 'shop' }]);
    expect(ui.message).toHaveBeenCalledWith('Why is there no traffic?', { modal: true, detail: 'It is turned off.\nTurn it on.\n\nshop: Maybe: A filter may hide them.' }, 'Turn On', 'Open Panel');
    expect(c.noTrafficAction).not.toHaveBeenCalled(); // closed
    expect(open).not.toHaveBeenCalled();
  });

  it('a button does its action; what only the panel can do opens it', async () => {
    const a = await start([off, filtered], 'Turn On');
    expect(a.c.noTrafficAction.mock.calls).toEqual([['turn-on', 'command']]);
    expect(a.open).not.toHaveBeenCalled();
    const b = await start([off, filtered], 'Open Panel');
    expect(b.c.noTrafficAction).not.toHaveBeenCalled();
    expect(b.open).toHaveBeenCalledTimes(1);
  });

  it('three buttons at the most, each once', async () => {
    await start((['restart-app', 'restart-app', 'show-log', 'guide', 'turn-on'] as const).map((action) => ({ ...off, action })));
    expect(ui.message.mock.calls[0].slice(2)).toEqual(['Stop and Start Again', 'Show Log', 'Open Guide']);
  });

  it('a failure is one sentence', async () => {
    ui.message.mockResolvedValueOnce('Turn On');
    await showNoTraffic({ whyNoTraffic: async () => [off], noTrafficAction: async () => Promise.reject(new Error('no.')) }, async () => undefined);
    expect(ui.error.mock.calls).toEqual([['Flutter Intercept: no.']]);
  });

  it('which app to start again is asked only when there are several', async () => {
    expect(await pickApp([])).toBeUndefined();
    expect(await pickApp([{ id: '1', name: 'shop' }])).toBe('1');
    expect(ui.pick).not.toHaveBeenCalled();
    ui.pick.mockResolvedValueOnce({ label: 'admin', id: '2' });
    expect(await pickApp([{ id: '1', name: 'shop' }, { id: '2', name: 'admin' }])).toBe('2');
    ui.pick.mockResolvedValueOnce(undefined);
    expect(await pickApp([{ id: '1', name: 'shop' }, { id: '2', name: 'admin' }])).toBeUndefined();
  });

  it('the guide opens at a page and a heading that exist', () => {
    const [, page, heading] = /\/blob\/main\/(docs\/guide\/[\w-]+\.md)#([\w-]+)$/.exec(GUIDE_URL)!;
    const headings = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', page), 'utf8').match(/^#+ .+$/gm)!;
    expect(headings.map((h) => h.replace(/^#+ /, '').toLowerCase().replace(/[^\w -]/g, '').replace(/ /g, '-'))).toContain(heading);
  });

  it('is in the command palette under the name of the contract', () => {
    const { contributes } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { commands: { command: string; title: string; category?: string }[] } };
    const c = contributes.commands.find((x) => x.command === 'flutterIntercept.explainNoTraffic')!;
    expect(c.category ? `${c.category}: ${c.title}` : c.title).toBe('Flutter Intercept: Why Is There No Traffic?');
  });
});
