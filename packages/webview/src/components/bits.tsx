import { Fragment, type ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Exchange, ExchangeState } from '../protocol';
import { isPaused, pauseClock, statusClassOf } from '../util';
import { gqlLabel, gqlTitle, isNative, NATIVE_READ_ONLY } from '../coverage';
import { KIND_BADGE, kindTitle } from '../frames';
import { TUNNEL_LABEL } from '../connection';
import { GRPC_TUNNEL_HINT, grpcStatusView, isGrpcStreaming } from '../grpc';
import { isWsMocked } from '../wsMock';
import { Icon } from './Icon';

const STATE_LABEL: Record<ExchangeState, string> = {
  'pending': 'pending',
  'paused-request': 'paused req',
  'paused-response': 'paused res',
  'completed': '',
  'mocked': 'mocked',
  'blocked': 'blocked',
  'aborted': 'aborted',
  'error': 'error',
};

const STATE_TITLE: Partial<Record<ExchangeState, string>> = {
  'paused-request': 'Paused before the request is sent to the server',
  'paused-response': 'Paused before the app receives the response',
  'mocked': 'Answered by a mock rule — the server was not contacted',
  'blocked': 'Blocked by a rule — the server was not contacted',
  'aborted': 'Aborted from the breakpoint editor',
};

/**
 * First in the `onKeyDown` of an editor for what a breakpoint holds: true for a key that is held down on a button or as
 * Ctrl/Cmd+Enter. It decided about the message before; the next one is on screen by now, and nobody has read it yet. A
 * new press counts, and typing isn't touched.
 */
export function isHeldKey(e: KeyboardEvent): boolean {
  if (!e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return false;
  const onButton = e.target instanceof Element && !!e.target.closest('button');
  if (!onButton && !(e.key === 'Enter' && (e.metaKey || e.ctrlKey))) return false;
  e.preventDefault();
  return true;
}

export function StateBadge({ ex, gaveUp }: { ex: Pick<Exchange, 'state' | 'error'> & Partial<Pick<Exchange, 'kind' | 'simulated'>>; gaveUp?: boolean }) {
  if (gaveUp) {
    return (
      <span class="badge state state-error state-gave-up" title={`${ex.error ?? 'Client closed the connection while paused'} — it can no longer be resumed`}>
        gave up
      </span>
    );
  }
  // CONTRACTS §27.1: a mocked WebSocket says so from the start; "pending" is every open connection.
  if (isWsMocked(ex) && (ex.state === 'pending' || isPaused(ex))) {
    return (
      <>
        <span class="badge state state-mocked" title="Answered by a WebSocket mock — the server was not contacted. The connection is open.">mocked</span>
        {isPaused(ex) && <span class={`badge state state-${ex.state}`} title="A message is held at a breakpoint">{STATE_LABEL[ex.state]}</span>}
      </>
    );
  }
  const label = STATE_LABEL[ex.state];
  if (!label) return null;
  return (
    <span class={`badge state state-${ex.state}`} title={ex.error ?? STATE_TITLE[ex.state] ?? ex.state}>
      {label}
    </span>
  );
}

/**
 * CONTRACTS §11.5 badges: WS / SSE, the GraphQL operation, `native` (read-only VM-profile capture) and a CORS
 * problem marker. `mini` = the list row's compact form.
 */
export function CoverageBadges({ ex, mini }: {
  ex: Pick<Exchange, 'kind' | 'frames' | 'framesDropped' | 'state' | 'graphql' | 'captured' | 'cors'>
    & Partial<Pick<Exchange, 'url' | 'tunnelBytes' | 'grpc' | 'grpcTunnel'>>;
  mini?: boolean;
}) {
  const m = mini ? ' mini' : '';
  const gql = gqlLabel(ex);
  return (
    <>
      {ex.kind === 'tunnel' && ex.grpcTunnel ? (
        // CONTRACTS §16.5: gRPC over TLS that wasn't decrypted — a lock and the decryptHosts hint.
        <span class={`badge${m} kind-badge kb-tunnel kb-grpc-tunnel`} title={kindTitle(ex)} aria-label={GRPC_TUNNEL_HINT}>
          <Icon name="lock" />{mini ? 'gRPC' : 'gRPC over TLS — not decrypted'}
        </span>
      ) : ex.kind === 'grpc' ? (
        <>
          <span class={`badge${m} kind-badge kb-grpc${ex.grpc?.web ? ' kb-grpc-web' : ''}`} title={kindTitle(ex)}>
            {ex.grpc?.web ? 'gRPC-Web' : KIND_BADGE.grpc}
          </span>
          {ex.grpc?.web === 'text' && (
            <span class={`badge${m} grpc-text-badge`} title="grpc-web-text: the body is base64">text</span>
          )}
          {isGrpcStreaming(ex) && (
            <span class={`badge${m} stream-badge`} title="Streaming: more than one message in a direction">stream</span>
          )}
        </>
      ) : ex.kind === 'tunnel' ? (
        // CONTRACTS §14.2: a lock — the connection was passed through, not decrypted.
        <span class={`badge${m} kind-badge kb-tunnel`} title={kindTitle(ex)} aria-label={TUNNEL_LABEL}>
          <Icon name="lock" />{mini ? KIND_BADGE.tunnel : TUNNEL_LABEL}
        </span>
      ) : ex.kind && <span class={`badge${m} kind-badge kb-${ex.kind}`} title={kindTitle(ex)}>{KIND_BADGE[ex.kind]}</span>}
      {gql && <span class={`badge${m} gql-badge`} title={gqlTitle(ex)}>{gql}</span>}
      {isNative(ex) && <span class={`badge${m} native-badge`} title={NATIVE_READ_ONLY}>native</span>}
      {ex.cors?.problem && <span class={`badge${m} cors-badge`} title={`CORS: ${ex.cors.problem}`}>CORS</span>}
    </>
  );
}

export function StatusText({ ex }: { ex: Pick<Exchange, 'state' | 'status'> & Partial<Pick<Exchange, 'kind' | 'grpc' | 'error'>> }) {
  if (ex.kind === 'grpc') {
    // CONTRACTS §16.5: the gRPC status code name (the HTTP status is nearly always 200).
    const g = grpcStatusView(ex);
    return <span class={`status grpc-status gs-${g.cls}`} title={g.title}>{g.text}</span>;
  }
  const cls = statusClassOf(ex) ?? 'none';
  if (ex.kind === 'tunnel' && ex.status === undefined && ex.state !== 'error' && ex.state !== 'blocked' && ex.state !== 'aborted') {
    return <span class="status sc-none" title="No HTTP status: the TLS connection was tunnelled, not decrypted">{ex.state === 'pending' ? '…' : '—'}</span>;
  }
  const text = ex.status ?? (ex.state === 'error' || ex.state === 'aborted' || ex.state === 'blocked' ? '✕' : '…');
  return <span class={`status sc-${cls}`}>{text}</span>;
}

export function Button(props: {
  children: ComponentChildren;
  onClick?: () => void;
  kind?: 'primary' | 'secondary' | 'icon' | 'danger';
  title?: string;
  disabled?: boolean;
  pressed?: boolean;
  expanded?: boolean;
  class?: string;
  type?: 'button' | 'submit';
}) {
  const kind = props.kind ?? 'secondary';
  return (
    <button
      type={props.type ?? 'button'}
      class={`btn btn-${kind}${props.class ? ' ' + props.class : ''}`}
      title={props.title}
      aria-label={kind === 'icon' ? props.title : undefined}
      aria-pressed={props.pressed}
      aria-expanded={props.expanded}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

/** Marks rules created through the Agent API ("[agent] …" names). */
export function AgentBadge({ title }: { title?: string }) {
  return <span class="badge agent-badge" title={title ?? 'Created by an AI agent'}>agent</span>;
}

/** Re-renders every `ms` while `active`; returns the current time. */
export function useNow(active: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return active ? now : Date.now();
}

/** "4:32" until the proxy auto-resumes a paused exchange (verbose: "auto-resumes in 4:32"). */
export function PauseTimer({ ex, verbose }: { ex: Pick<Exchange, 'state' | 'pausedAt' | 'pauseDeadline'>; verbose?: boolean }) {
  const now = useNow(isPaused(ex));
  const c = pauseClock(ex, now);
  if (!c) return null;
  const text = verbose
    ? ex.pauseDeadline !== undefined
      ? c.label === '0:00' ? 'auto-resuming unedited…' : `auto-resumes in ${c.label}`
      : `paused for ${c.label}`
    : c.label;
  return <span class={`countdown${c.urgent ? ' urgent' : ''}`} title={c.title}>{text}</span>;
}

// ---------------------------------------------------------------- menus

export interface MenuItem { label: string; onSelect: () => void; disabled?: boolean; title?: string; separatorBefore?: boolean }

/**
 * Keyboard-accessible menu (role=menu): focuses the first enabled item, ↑/↓/Home/End move, Enter/Space
 * activate, Escape/Tab close. A pointer-down outside closes it. `at` (context menu) or `anchor` (the button it
 * belongs to) positions it through CSSOM, which the strict style-src CSP allows. It is a popover: in the browser's top
 * layer no pane clips it and no container moves it (REVIEW-17 #7, 11e).
 */
export function MenuList({ items, onClose, label, at, anchor }: {
  items: MenuItem[]; onClose: (restoreFocus: boolean) => void; label: string; at?: { x: number; y: number };
  anchor?: { current: HTMLElement | null };
}) {
  const ref = useRef<HTMLDivElement>(null);
  const enabled = () => Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? []);
  // Runs before the focus moves in: what isn't placed yet could be scrolled to.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    try { el.showPopover?.(); } catch { /* shown in place */ }
    placeMenu(el, at ?? anchor?.current?.getBoundingClientRect());
  }, [at?.x, at?.y]);
  useLayoutEffect(() => {
    // With nothing to choose (every item disabled) the menu itself takes focus, so Escape still closes it.
    (enabled()[0] ?? ref.current)?.focus();
    const onDown = (e: Event) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(false); };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);
  // The menu doesn't move with its button: it closes when the button moves.
  useEffect(() => {
    if (!anchor) return;
    const onResize = () => onClose(true);
    const onScroll = (e: Event) => { if (e.target instanceof Node && anchor.current && e.target.contains(anchor.current)) onClose(false); };
    window.addEventListener('resize', onResize);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, []);
  const onKeyDown = (e: KeyboardEvent) => {
    const list = enabled();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    switch (e.key) {
      case 'ArrowDown': next = (i + 1) % list.length; break;
      case 'ArrowUp': next = (i - 1 + list.length) % list.length; break;
      case 'Home': next = 0; break;
      case 'End': next = list.length - 1; break;
      case 'Escape': e.preventDefault(); e.stopPropagation(); onClose(true); return;
      case 'Tab': onClose(false); return;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (!list.length) return;
    list[next]?.focus();
  };
  return (
    <div ref={ref} class={`menu${at ? ' context' : ''}`} role="menu" popover="manual" aria-label={label} tabIndex={-1} onKeyDown={onKeyDown}>
      {items.map((it) => (
        <Fragment key={it.label}>
          {it.separatorBefore && <div class="menu-sep" role="separator" />}
          <button type="button" role="menuitem" class="menu-item" disabled={it.disabled} title={it.title}
            onClick={() => { onClose(true); it.onSelect(); }}>
            {it.label}
          </button>
        </Fragment>
      ))}
    </div>
  );
}

/** Gap to the edges of the panel, and between a button and its menu. */
const MENU_GAP = 4;

/** Next to a point or below a button; to the other side where there is no room, and never larger than the panel. */
function placeMenu(el: HTMLElement, to: { x: number; y: number; right?: number; bottom?: number } | undefined): void {
  if (!to) return;
  const [w, h] = [window.innerWidth, window.innerHeight];
  el.style.maxHeight = `${h - 2 * MENU_GAP}px`;
  el.style.maxWidth = `${w - 2 * MENU_GAP}px`;
  const m = el.getBoundingClientRect();
  const below = to.bottom === undefined ? to.y : to.bottom + 2;
  const above = to.y - m.height - 2;
  const x = to.x + m.width <= w - MENU_GAP ? to.x : (to.right ?? w - MENU_GAP) - m.width;
  const lowest = h - MENU_GAP - m.height;
  const y = below <= lowest ? below : to.bottom !== undefined && above >= MENU_GAP ? Math.min(above, lowest) : lowest;
  el.style.left = `${Math.max(MENU_GAP, Math.min(x, w - MENU_GAP - m.width))}px`;
  el.style.top = `${Math.max(MENU_GAP, y)}px`;
}

/** A button that opens a MenuList below it. `buttonLabel` names the button when its content is only a mark ("▾"). */
export function MenuButton({ label, title, items, children, class: cls, disabled, buttonLabel }: {
  label: string; title?: string; items: MenuItem[]; children: ComponentChildren; class?: string; disabled?: boolean;
  buttonLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <span class={`menu-anchor${cls ? ' ' + cls : ''}`}>
      <button ref={btn} type="button" class="btn btn-secondary" title={title} aria-label={buttonLabel} aria-haspopup="menu" aria-expanded={open && !disabled}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === 'ArrowDown' && !open) { e.preventDefault(); setOpen(true); } }}>
        {children}
      </button>
      {open && !disabled && (
        <MenuList label={label} items={items} anchor={btn} onClose={(restore) => { setOpen(false); if (restore) btn.current?.focus(); }} />
      )}
    </span>
  );
}
