/** CONTRACTS §28.1 – §28.3: "Why is there no traffic?" in the empty panel, and the report of a request. Both are asked for, never on their own. */
import type { HostMsg, NoTrafficAnswer } from '../protocol';
import type { State } from './core';

/** The checks of the host take up to 3 s each. A host that says nothing by then gets no longer a spinner; a later answer still counts. */
export const HELP_WAIT_MS = 8000;
const MAX_ANSWERS = 5;

export interface NoTrafficView {
  /** Waiting for the answer since then. */
  askedAt?: number;
  /** Certain ones first. */
  answers?: NoTrafficAnswer[];
  /** No answer came, or the host couldn't give one. */
  failed?: true;
  /** One of the buttons was used, or an app started or ended: the answers may no longer be true. */
  outdated?: true;
}

export interface ReportView {
  /** Bumped by every opening and every new try. */
  askedAt?: number;
  id: string;
  /** "GET /v1/me" */
  label: string;
  /** What the host sent: text, never markup. */
  markdown?: string;
  problem?: string;
  /** `saveReport` was posted: what the host says next about a file or an error is about it. */
  saving?: true;
  saved?: string;
}

export interface HelpState { noTraffic?: NoTrafficView; report?: ReportView }
export const NO_HELP: HelpState = {};

export type HelpAction =
  /** `explainNoTraffic` was posted. */
  | { type: 'noTrafficAsked'; at: number }
  | { type: 'noTrafficLate' }
  /** A button of an answer that changes something was used. */
  | { type: 'noTrafficActed' }
  /** The empty panel is gone. */
  | { type: 'noTrafficDone' }
  /** The hosts that were passed on without decryption, in the list. */
  | { type: 'showTunnels' }
  /** `makeReport` was posted. */
  | { type: 'reportAsked'; id: string; label: string; at: number }
  | { type: 'reportLate' }
  | { type: 'reportSaving' }
  | { type: 'closeReport' };

const withHelp = (s: State, patch: HelpState): State => ({ ...s, help: { ...s.help, ...patch } });

const isAnswer = (a: unknown): a is NoTrafficAnswer => typeof a === 'object' && a !== null && typeof (a as NoTrafficAnswer).text === 'string';

/** After a host message: `before` is the state it was applied to. */
export function helpAfterMsg(before: State, state: State, msg: HostMsg): State {
  const { noTraffic, report } = state.help;
  if (!noTraffic && !report) return state;
  switch (msg.type) {
    case 'noTraffic': {
      if (!noTraffic || noTraffic.answers) return state; // nobody waits for it
      const list = Array.isArray(msg.answers) ? msg.answers.filter(isAnswer) : [];
      if (!list.length) return withHelp(state, { noTraffic: { failed: true } });
      return withHelp(state, { noTraffic: { answers: [...list.filter((a) => a.certain), ...list.filter((a) => !a.certain)].slice(0, MAX_ANSWERS) } });
    }
    case 'report':
      if (!report || report.id !== msg.id || report.markdown !== undefined || typeof msg.markdown !== 'string') return state;
      return withHelp(state, { report: { id: report.id, label: report.label, markdown: msg.markdown } });
    case 'error':
      return withHelp(state, {
        noTraffic: noTraffic?.askedAt !== undefined ? { failed: true } : noTraffic,
        report: report && (report.askedAt !== undefined || report.saving) ? { ...report, askedAt: undefined, saving: undefined, problem: msg.message } : report,
      });
    case 'bodySaved':
    case 'exported':
      // `bodySaved` without a name: the user closed the dialog
      return report?.saving ? withHelp(state, { report: { ...report, saving: undefined, saved: msg.type === 'bodySaved' && !msg.name ? undefined : state.notice?.text } }) : state;
    case 'status':
    case 'snapshot': {
      const [a, b] = [before.status, state.status];
      if (!noTraffic?.answers || noTraffic.outdated || (a.interceptEnabled === b.interceptEnabled && a.sessions === b.sessions && a.proxyRunning === b.proxyRunning)) return state;
      return withHelp(state, { noTraffic: { ...noTraffic, outdated: true } });
    }
    default:
      return state;
  }
}

/** `showTunnels` is about the list: ./reducer. */
export function applyHelpAction(state: State, action: Exclude<HelpAction, { type: 'showTunnels' }>): State {
  const { noTraffic, report } = state.help;
  switch (action.type) {
    case 'noTrafficAsked': return withHelp(state, { noTraffic: { askedAt: action.at } });
    case 'noTrafficLate': return noTraffic?.askedAt === undefined ? state : withHelp(state, { noTraffic: { failed: true } });
    case 'noTrafficActed': return noTraffic?.answers ? withHelp(state, { noTraffic: { ...noTraffic, outdated: true } }) : state;
    case 'noTrafficDone': return noTraffic ? withHelp(state, { noTraffic: undefined }) : state;
    case 'reportAsked': return withHelp(state, { report: { id: action.id, label: action.label, askedAt: action.at } });
    case 'reportLate': return report?.askedAt === undefined ? state
      : withHelp(state, { report: { ...report, askedAt: undefined, problem: 'No report came from Flutter Intercept.' } });
    case 'reportSaving': return report?.markdown === undefined ? state : withHelp(state, { report: { ...report, saving: true, saved: undefined, problem: undefined } });
    case 'closeReport': return report ? withHelp(state, { report: undefined }) : state;
  }
}
