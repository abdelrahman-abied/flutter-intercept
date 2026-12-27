/** The reducer: UI actions (host messages are applied by ./hostMsg). Split out of ../state.ts (QUALITY-1 Q6). */
import { hideIssue, issueLabel } from '../issues';
import { togglePick } from '../scenarios';
import { isPaused } from '../util';
import { NO_WS_DRAFT } from '../ws';
import { blankComposer, composerFromExchange, composerLate } from './composer';
import { type Action, DETAIL_TABS, type Draft, EMPTY_FILTERS, NEW_RULE, type State, VIEWS } from './core';
import { currentDraft } from './drafts';
import { filterExchanges, findExchange } from './filtering';
import { applyBesideFile, exchangeById, isOpenedId, showFile, shownExchanges } from './insight';
import { applyHostMsg } from './hostMsg';
import { applyHelpAction, helpAfterMsg } from './help';
import { hideComposer, notice, omit, tabFor, tabForSelect } from './internal';
import { framesSeen, heldKey, tooLateText } from './wsDecision';

// ---------------------------------------------------------------- reducer

/** The list under the filter row goes with the Traffic view: it must not come back, with the focus, on the way there. */
const closePanel = (insight: State['insight']): State['insight'] => (insight.panel ? { ...insight, panel: undefined } : insight);

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'host':
      return action.msgs.reduce((s, m) => helpAfterMsg(s, applyBesideFile(s, m, applyHostMsg), m), state);

    case 'restore': {
      const p = action.persisted;
      return {
        ...state,
        filters: p.filters ? { ...EMPTY_FILTERS, ...p.filters } : state.filters,
        view: p.view && VIEWS.includes(p.view) ? p.view : state.view,
        detailTab: p.detailTab && DETAIL_TABS.includes(p.detailTab) ? p.detailTab : state.detailTab,
        selectedId: p.selectedId ?? state.selectedId,
        splitPct: p.splitPct ?? state.splitPct,
        drafts: p.drafts ?? state.drafts,
        editingRuleId: p.editingRuleId ?? state.editingRuleId,
        composer: p.composer ? { ...p.composer, sending: false } : state.composer,
        dismissedWarnings: Array.isArray(p.dismissedWarnings) ? p.dismissedWarnings.filter((x) => typeof x === 'string') : state.dismissedWarnings,
        showWaterfall: typeof p.showWaterfall === 'boolean' ? p.showWaterfall : state.showWaterfall,
        hiddenIssues: Array.isArray(p.hiddenIssues) ? p.hiddenIssues.filter((x) => typeof x === 'string') : state.hiddenIssues,
      };
    }

    case 'select': {
      const ex = exchangeById(state, action.id);
      // A live request (from the Auth tab, say) while an opened file is on screen: back to live traffic.
      const s = ex && !isOpenedId(ex.id) ? showFile(state, undefined) : state;
      return { ...s, selectedId: ex?.id, detailTab: tabForSelect(ex, s.detailTab), composer: hideComposer(s.composer) };
    }

    case 'move': {
      const list = filterExchanges(shownExchanges(state), state.filters, state.contracts, state.bodies.found, state.insight.apps);
      if (!list.length) return state;
      const cur = state.selectedId ? list.findIndex((e) => e.id === state.selectedId) : -1;
      let idx: number;
      switch (action.to) {
        case 'first': idx = 0; break;
        case 'last': idx = list.length - 1; break;
        case 'next': idx = cur < 0 ? 0 : Math.min(cur + 1, list.length - 1); break;
        case 'prev': idx = cur < 0 ? list.length - 1 : Math.max(cur - 1, 0); break;
      }
      const ex = list[idx];
      return { ...state, selectedId: ex.id, detailTab: tabForSelect(ex, state.detailTab), composer: hideComposer(state.composer) };
    }

    case 'setFilters':
      return { ...state, filters: { ...state.filters, ...action.patch } };

    case 'toggleStatusClass': {
      const cur = state.filters.statusClasses;
      const statusClasses = cur.includes(action.cls) ? cur.filter((c) => c !== action.cls) : [...cur, action.cls];
      return { ...state, filters: { ...state.filters, statusClasses } };
    }

    case 'clearFilters':
      // "Show browser traffic" is a view preference, not a filter: it survives clearing.
      return { ...state, filters: { ...EMPTY_FILTERS, showBrowser: state.filters.showBrowser } };

    case 'showTunnels': {
      const s = showFile(state, undefined);
      if (!s.exchanges.some((e) => e.kind === 'tunnel')) return { ...s, notice: notice('These connections are no longer in the list.') };
      return { ...s, view: 'traffic', filters: { ...EMPTY_FILTERS, showBrowser: s.filters.showBrowser, text: 'kind:tunnel' } };
    }

    case 'noTrafficAsked':
    case 'noTrafficLate':
    case 'noTrafficActed':
    case 'noTrafficDone':
    case 'reportAsked':
    case 'reportLate':
    case 'reportSaving':
    case 'closeReport':
      return applyHelpAction(state, action);

    case 'showPaused': {
      // Jump to the next paused exchange after the current selection (wrapping).
      const paused = state.exchanges.filter(isPaused);
      if (!paused.length) return state;
      const s = showFile(state, undefined);
      const cur = paused.findIndex((e) => e.id === s.selectedId);
      const ex = paused[(cur + 1) % paused.length];
      const visible = filterExchanges(s.exchanges, s.filters, s.contracts, s.bodies.found, s.insight.apps).some((e) => e.id === ex.id);
      return {
        ...s,
        view: 'traffic',
        selectedId: ex.id,
        detailTab: tabFor(ex, s.detailTab),
        filters: visible ? s.filters : { ...EMPTY_FILTERS, pausedOnly: true, showBrowser: s.filters.showBrowser || !!ex.browserInternal },
      };
    }

    case 'setView':
      // Moving on also stops waiting for a fake backend (the IDE's questions may have been cancelled).
      return { ...state, view: action.view, awaitingFakeBackend: undefined, insight: closePanel(state.insight) };

    case 'setDetailTab':
      return { ...state, detailTab: action.tab };

    case 'setDraft':
      return { ...state, drafts: { ...state.drafts, [action.id]: action.draft } };

    case 'patchDraft': {
      // Merge into the *current* draft (not a render-time copy) so back-to-back edits compose.
      const ex = findExchange(state, action.id);
      const cur = ex && currentDraft(state, ex);
      if (!cur) return state;
      return { ...state, drafts: { ...state.drafts, [action.id]: { ...cur, ...action.patch } as Draft } };
    }

    case 'discardDraft':
      return { ...state, drafts: omit(state.drafts, action.id) };

    case 'resolving': {
      let flag: State['resolving'][string] = true;
      if (action.ws) {
        // §26.6: the next message got here before the click did. Nobody waits for an answer; the next one is free to decide.
        const ex = exchangeById(state, action.id);
        if (!ex || heldKey(ex) !== action.ws.key) return { ...state, notice: notice(tooLateText(action.ws.act)) };
        flag = { ...action.ws, seen: framesSeen(ex) };
      }
      // The draft is kept: if the host rejects the edit (an 'error' message), the user can fix it.
      // It is dropped once the exchange leaves this paused phase.
      return { ...state, resolving: { ...state.resolving, [action.id]: flag } };
    }

    case 'setRules': {
      const next = { ...state, rules: action.rules };
      if (state.editingRuleId && state.editingRuleId !== NEW_RULE && !action.rules.some((r) => r.id === state.editingRuleId)) {
        next.editingRuleId = undefined;
      }
      if (action.notice) next.notice = notice(action.notice, action.undoable ? state.rules : undefined);
      return next;
    }

    case 'editRule':
      return {
        ...state, editingRuleId: action.id, view: action.id ? 'rules' : state.view, ruleTemplate: undefined,
        ruleNotes: action.id === state.editingRuleId ? state.ruleNotes : undefined, // a double click on the open one keeps them
      };

    case 'newRuleFrom':
      return { ...state, editingRuleId: NEW_RULE, view: 'rules', ruleTemplate: action.rule, ruleNotes: undefined };

    case 'patchGrpcComposer':
      if (!state.composer?.grpc) return state;
      return { ...state, composer: { ...state.composer, grpc: { ...state.composer.grpc, ...action.patch } } };

    case 'awaitRule':
      return { ...state, awaitingRule: { kind: action.kind, knownIds: state.rules.map((r) => r.id), label: action.label } };

    case 'awaitFakeBackend':
      return { ...state, awaitingFakeBackend: { knownIds: (state.status.collections ?? []).map((c) => c.id) } };

    case 'notice':
      return { ...state, notice: action.text ? { ...notice(action.text, undefined, action.short), title: action.title } : undefined };

    case 'dismissErrors':
      return { ...state, hostErrors: [] };

    case 'setSplit':
      return { ...state, splitPct: Math.max(20, Math.min(80, action.pct)) };

    case 'openComposer': {
      // Reopening on the same exchange keeps the hidden draft; another exchange (or a blank one) starts fresh.
      const cur = state.composer;
      if (cur && cur.resentFrom === action.id && !cur.sending) {
        return { ...state, view: 'traffic', composer: { ...cur, open: true } };
      }
      const ex = exchangeById(state, action.id);
      if (action.id && !ex) return state;
      return { ...state, view: 'traffic', composer: ex ? composerFromExchange(ex, state.grpcDecoded[ex.id]) : blankComposer() };
    }

    case 'patchComposer':
      if (!state.composer) return state;
      return { ...state, composer: { ...state.composer, draft: { ...state.composer.draft, ...action.patch } } };

    case 'closeComposer':
      return { ...state, composer: action.discard ? undefined : hideComposer(state.composer) };

    case 'composerSending':
      return state.composer ? { ...state, composer: { ...state.composer, sending: true } } : state;

    case 'composerBody':
      return { ...state, composer: composerLate(state.composer, action.late) };

    case 'dismissWarning':
      if (state.dismissedWarnings.includes(action.id)) return state;
      return { ...state, dismissedWarnings: [...state.dismissedWarnings, action.id] };

    case 'pickRecording':
      if (!state.recordings.some((r) => r.id === action.id)) return state;
      return { ...state, recordingPicks: togglePick(state.recordingPicks, action.id) };

    case 'clearRecordingPicks':
      return state.recordingPicks.length ? { ...state, recordingPicks: [] } : state;

    case 'toggleWaterfall':
      return { ...state, showWaterfall: !state.showWaterfall };

    case 'showIssue': {
      const issue = state.trafficIssues.find((i) => i.id === action.id);
      if (!issue) return state;
      const listed = new Set(state.exchanges.map((e) => e.id));
      const want = issue.ids.filter((id) => listed.has(id)).length;
      if (!want) return { ...state, notice: notice('Those requests are no longer listed (cleared, or dropped from the history).') };
      const s = showFile(state, undefined); // issues are about live traffic
      const filter = { id: issue.id, label: issueLabel(issue), ids: issue.ids };
      // Other filters stay unless they hide one of the requests.
      const filters = { ...s.filters, issue: filter };
      const all = filterExchanges(s.exchanges, filters, s.contracts, s.bodies.found, s.insight.apps).length === want;
      return { ...s, view: 'traffic', filters: all ? filters : { ...EMPTY_FILTERS, showBrowser: s.filters.showBrowser, issue: filter } };
    }

    case 'hideIssue':
      return { ...state, hiddenIssues: hideIssue(state.hiddenIssues, action.id, action.hidden) };

    case 'selectForCompare':
      return { ...state, compareId: exchangeById(state, action.id)?.id };

    case 'showFile':
      return showFile(state, action.id);

    case 'openPanel': {
      // Both are about live traffic and hang from the Traffic view's filter row.
      const s = action.panel ? { ...showFile(state, undefined), view: 'traffic' as const } : state;
      return { ...s, insight: { ...s.insight, panel: action.panel } };
    }

    case 'hideError': {
      const rest = state.insight.hiddenErrors.filter((k) => k !== action.key);
      return { ...state, insight: { ...state.insight, hiddenErrors: action.hidden ? [...rest, action.key] : rest } };
    }

    case 'patchWsDraft':
      return { ...state, insight: { ...state.insight, wsDraft: { ...NO_WS_DRAFT, ...state.insight.wsDraft, ...action.patch } } };

    case 'showExchange':
      // The same way as a notification's "Show": filters that hide it are cleared, a request that is gone gets a note.
      return applyBesideFile({ ...state, insight: { ...state.insight, panel: undefined } }, { type: 'select', id: action.id }, applyHostMsg);

    case 'openCertDialog':
      return { ...state, certDialog: { id: (state.certDialog?.id ?? 0) + 1, host: action.host, files: {} } };

    case 'closeCertDialog':
      return state.certDialog ? { ...state, certDialog: undefined } : state;

    case 'certPicking':
      return state.certDialog ? { ...state, certDialog: { ...state.certDialog, picking: action.role, problem: undefined } } : state;

    case 'certSaving':
      return state.certDialog ? { ...state, certDialog: { ...state.certDialog, saving: action.host, problem: undefined } } : state;

    case 'grpcRequested': {
      const prev = state.grpcDecoded[action.id];
      return {
        ...state,
        // The previous answer stays on screen until the new one arrives.
        grpcDecoded: { ...state.grpcDecoded, [action.id]: { ...prev, key: action.key, base: action.base, requestedAt: action.at } },
      };
    }

    case 'patchCollectionEndpoint': {
      const list = state.collectionEndpoints.get(action.id);
      if (!list) return state;
      const targetKey = action.patch.example?.endpoint ?? action.patch.off?.endpoint;
      if (!targetKey) return state;
      let changed = false;
      const updated = list.map((ep) => {
        if (ep.key !== targetKey) return ep;
        changed = true;
        const next = { ...ep };
        if (action.patch.example) next.selected = action.patch.example.name;
        if (action.patch.off) {
          if (action.patch.off.off) next.off = true;
          else delete next.off;
        }
        return next;
      });
      if (!changed) return state;
      const nextMap = new Map(state.collectionEndpoints);
      nextMap.set(action.id, updated);
      return { ...state, collectionEndpoints: nextMap };
    }

    case 'collectionRequested': {
      if (state.collectionRequested.has(action.id)) return state;
      const next = new Set(state.collectionRequested);
      next.add(action.id);
      return { ...state, collectionRequested: next };
    }
  }
}
