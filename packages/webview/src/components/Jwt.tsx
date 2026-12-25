// CONTRACTS §25.2: "Decode" for a JSON Web Token in a header or a JSON value. The decoded text exists only while it is on
// screen: it is not copied, saved or sent anywhere. Until "Decode" is pressed only the header is looked at (REVIEW-17 #2).
import { useMemo, useState } from 'preact/hooks';
import { claimText, decodeJwt, localDateTime, looksLikeJwt, type DecodedJwt } from '../jwt';

/** `jwt` is set while it is open; null = its claims can't be read. */
export interface JwtToggle { jwt?: DecodedJwt | null; open: boolean; toggle: () => void }

/** For a `text` that is a whole JWT: an open / closed state that ends with this token, and the token decoded while open. */
export function useJwt(text: string | undefined): JwtToggle | undefined {
  const is = useMemo(() => text !== undefined && looksLikeJwt(text), [text]);
  const [openFor, setOpenFor] = useState<string | undefined>();
  const open = is && openFor === text;
  const jwt = useMemo(() => (open ? decodeJwt(text!) ?? null : undefined), [open, text]);
  if (!is) return undefined;
  return { jwt, open, toggle: () => setOpenFor(open ? undefined : text) };
}

export function DecodeButton({ jwt }: { jwt: JwtToggle }) {
  return (
    <button type="button" class="link jwt-toggle" aria-expanded={jwt.open} title="Read this JSON Web Token (its signature is not checked)"
      onClick={(e) => { e.stopPropagation(); jwt.toggle(); }}>
      Decode
    </button>
  );
}

/** Header, claims and times. `at` = when the request was sent. */
export function JwtPanel({ jwt, at }: { jwt: JwtToggle['jwt']; at: number }) {
  if (!jwt) return <div class="jwt" role="group" aria-label="Decoded token">This looks like a JSON Web Token, but its claims can't be read.</div>;
  return (
    <div class="jwt" role="group" aria-label="Decoded token">
      <div class="jwt-note">JSON Web Token · <strong>signature not checked</strong></div>
      {jwt.times.length > 0 && (
        <ul class="jwt-times" aria-label="Times of the token">
          {jwt.times.map((t) => {
            const rel = claimText(t.claim, t.at, at);
            return (
              <li key={t.claim}>
                <code>{t.claim}</code>
                <time dateTime={new Date(t.at).toISOString()} title={new Date(t.at).toISOString()}>{localDateTime(t.at)}</time>
                <span class={rel.bad ? 'jwt-bad' : 'muted'}>{rel.text}</span>
              </li>
            );
          })}
        </ul>
      )}
      <div class="jwt-title">Header</div>
      <pre class="code">{jwt.header}</pre>
      <div class="jwt-title">Claims</div>
      <pre class="code">{jwt.claims}</pre>
    </div>
  );
}
