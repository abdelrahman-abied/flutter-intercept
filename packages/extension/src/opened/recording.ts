/**
 * A recording shown like an opened file (CONTRACTS §26.7). The store has validated it (recordings/validate.ts); here it only
 * gets ids of its own and the limits every opened file has. The recording itself is not changed.
 */
import type { Exchange } from '@flutter-intercept/proxy';
import type { Recording } from '../recordings/types';
import { MAX_REQUESTS } from './har';
import type { OpenedTraffic } from './types';
import { amount, bodyOfBytes, bodyOfText, lineOf, MAX_BODY_BYTES, numbered } from './values';

export function openRecording(rec: Recording, id: string): OpenedTraffic {
  const problems: string[] = [];
  let cut = 0;
  const exchanges = rec.entries.slice(0, MAX_REQUESTS).map((entry): Exchange => {
    // `grpcRequestHash` / `incomplete` are for replaying, `resentFrom` names a request that isn't here
    const { grpcRequestHash: _hash, incomplete, resentFrom: _from, ...e } = entry;
    for (const side of ['requestBody', 'responseBody'] as const) {
      const body = e[side];
      if (!body || body.text.length <= MAX_BODY_BYTES / 3) continue;
      const kept = body.encoding === 'base64' ? bodyOfBytes(Buffer.from(body.text, 'base64'), body.truncated) : bodyOfText(body.text, body.truncated);
      if (!kept.truncated || kept.text.length === body.text.length) continue;
      e[side] = kept;
      cut++;
    }
    if (incomplete) e.notes = [...(e.notes ?? []), 'Some messages of this call were not recorded in full.'];
    return e;
  });
  const skipped = rec.entries.length - exchanges.length;
  if (skipped) problems.push(`Only the first ${MAX_REQUESTS.toLocaleString('en-US')} requests are shown; ${amount(skipped, 'more is', 'more are')} in the recording.`);
  if (!exchanges.length) problems.push('The recording holds no requests.');
  if (cut) problems.push(`${amount(cut, 'body was', 'bodies were')} longer than 5 MB and cut.`);
  numbered(exchanges, id);
  return { id, name: lineOf(rec.name, 200) ?? 'Recording', kind: 'recording', count: exchanges.length, skipped, problems, exchanges };
}
