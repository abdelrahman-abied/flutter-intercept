/** CONTRACTS §28.1: the answers of the command "Why Is There No Traffic?", outside of the panel. */
import * as vscode from 'vscode';
import { HOST_ACTIONS, type HostAction } from '../debug/noTraffic';
import type { InterceptController } from './controller';
import type { NoTrafficAction, NoTrafficAnswer } from './protocol';

/** The `guide` action: clients and isolates that go around the proxy, which are the answers that have it. */
export const GUIDE_URL = 'https://github.com/abdelrahman-abied/flutter-intercept/blob/main/docs/guide/limitations.md#requests-and-certificates';

const BUTTONS: Record<NoTrafficAction, string> = {
  'turn-on': 'Turn On',
  'turn-on-web': 'Turn On Flutter Web',
  'start-app': 'Start App',
  'restart-app': 'Stop and Start Again',
  reconnect: 'Connect Again',
  'show-log': 'Show Log',
  guide: 'Open Guide',
  // done in the panel
  'clear-filters': 'Open Panel',
  'show-tunnels': 'Open Panel',
};
const MAX_BUTTONS = 3;

/** One paragraph for each answer. */
export function answersText(answers: readonly NoTrafficAnswer[]): string {
  return answers.map((a) => `${a.app ? `${a.app}: ` : ''}${a.certain ? '' : 'Maybe: '}${a.text}${a.fix ? `\n${a.fix}` : ''}`).join('\n\n');
}

export async function showNoTraffic(controller: Pick<InterceptController, 'whyNoTraffic' | 'noTrafficAction'>, openPanel: () => Promise<unknown>): Promise<void> {
  try {
    const answers = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Flutter Intercept: looking for the reason' }, () => controller.whyNoTraffic('command'));
    const actions = [...new Set(answers.flatMap((a) => a.action ?? []))];
    const buttons = [...new Set(actions.map((a) => BUTTONS[a]))].slice(0, MAX_BUTTONS);
    const chosen = await vscode.window.showInformationMessage('Why is there no traffic?', { modal: true, detail: answersText(answers) }, ...buttons);
    const action = chosen === undefined ? undefined : actions.find((a) => BUTTONS[a] === chosen);
    if (!action) return;
    if ((HOST_ACTIONS as readonly string[]).includes(action)) await controller.noTrafficAction(action as HostAction, 'command');
    else await openPanel();
  } catch (e) {
    void vscode.window.showErrorMessage(`Flutter Intercept: ${(e as Error).message}`);
  }
}

/** Which of several apps to start again; undefined: none. */
export async function pickApp(apps: { id: string; name: string }[]): Promise<string | undefined> {
  if (apps.length < 2) return apps[0]?.id;
  return (await vscode.window.showQuickPick(apps.map((a) => ({ label: a.name, id: a.id })), { placeHolder: 'Which app should be stopped and started again?' }))?.id;
}
