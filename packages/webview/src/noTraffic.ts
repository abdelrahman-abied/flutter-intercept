// CONTRACTS §28.1: the words around the answers to "Why is there no traffic?". The answers themselves come from the host.
import type { NoTrafficAction, NoTrafficAnswer } from './protocol';

export const ACTION_LABEL: Record<NoTrafficAction, string> = {
  'turn-on': 'Turn on',
  'turn-on-web': 'Turn on Flutter Web',
  'start-app': 'Start app',
  'restart-app': 'Stop and start again',
  reconnect: 'Connect again',
  'clear-filters': 'Clear filters',
  'show-tunnels': 'Show connections',
  'show-log': 'Show log',
  guide: 'Open guide',
};

/** The button of an answer; none for an action that this version doesn't know. */
export const actionLabel = (a: NoTrafficAction | undefined): string | undefined => (a !== undefined && Object.hasOwn(ACTION_LABEL, a) ? ACTION_LABEL[a] : undefined);

/** They only show something: the answers stay as true as they were. */
export const LOOKS_ONLY: ReadonlySet<NoTrafficAction> = new Set<NoTrafficAction>(['show-log', 'guide']);

/** Above the answers: how sure they are, in words. */
export function answersTitle(answers: readonly NoTrafficAnswer[]): string {
  const sure = answers.filter((a) => a.certain).length;
  const maybe = answers.length - sure;
  if (!sure) return maybe === 1 ? 'This may be the reason' : 'One of these may be the reason';
  return `Found ${sure === 1 ? 'the reason' : `${sure} reasons`}${maybe ? `, and ${maybe === 1 ? 'one' : maybe} more that may apply` : ''}`;
}
