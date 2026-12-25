/** Duplicate requests and N+1 in the panel (CONTRACTS §25.4): the words for an issue and the hidden ones. Pure. */
import type { TrafficIssue } from './protocol';
import { formatBytes, formatDuration, shortFrameLocation } from './util';

export const ISSUE_KIND: Record<TrafficIssue['kind'], string> = { duplicate: 'Duplicate', 'n+1': 'N+1' };
export const ISSUE_TITLE: Record<TrafficIssue['kind'], string> = {
  duplicate: 'The same request (method, URL and body) was sent more than once in a short time',
  'n+1': 'One request per item: the same call with another id each time, right after one another. One request for the whole list would do.',
};

/** Hidden ids kept (issue ids are stable, so they can't be pruned when an issue is gone). */
const MAX_HIDDEN = 500;

export function hideIssue(hidden: string[], id: string, hide: boolean): string[] {
  const rest = hidden.filter((x) => x !== id);
  return hide ? [...rest, id].slice(-MAX_HIDDEN) : rest;
}

/** "N+1 GET /users/{id}" */
export const issueLabel = (i: Pick<TrafficIssue, 'kind' | 'method' | 'route'>): string => `${ISSUE_KIND[i.kind]} ${i.method} ${i.route}`;

/** "8 requests in 420 ms · 1.32 s and 12.0 kB extra" */
export function issueFacts(i: Pick<TrafficIssue, 'count' | 'windowMs' | 'extraMs' | 'extraBytes'>): string {
  const extra = [i.extraMs > 0 ? formatDuration(i.extraMs) : '', i.extraBytes > 0 ? formatBytes(i.extraBytes) : ''].filter(Boolean);
  return `${i.count} requests in ${formatDuration(i.windowMs)}${extra.length ? ` · ${extra.join(' and ')} extra` : ''}`;
}

/** The host's `uri:line:column` as the panel shows call sites: "data/cart_api.dart:19". */
export function issueLocation(location: string): string {
  const m = /^(.*?):(\d+)(?::\d+)?$/.exec(location);
  return shortFrameLocation(m ? { uri: m[1], line: Number(m[2]) } : { uri: location });
}
