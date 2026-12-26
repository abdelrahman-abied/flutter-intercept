// What opens under the filter row: issues (CONTRACTS §25.4), app errors (§26.4), the resilience check (§26.9).
import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { Button } from './bits';
import { Icon } from './Icon';

/** For a control that is gone after its click: the keyboard stays in the filter row. */
export const focusFilter = () => document.querySelector<HTMLElement>('.filter-text')?.focus();

/** With less room than this below the toolbar, the panel covers the toolbar too. */
const MIN_ROOM = 200;

/** Keeps it inside the window: it hangs from the toolbar, whose height depends on the width. */
function place(el: HTMLElement): void {
  el.style.top = '';
  const top = el.getBoundingClientRect().top;
  const height = window.innerHeight;
  const room = height - top - 8;
  const over = room < MIN_ROOM && room < el.scrollHeight;
  if (over) el.style.top = `${el.offsetTop - top + 4}px`;
  el.style.maxHeight = `${Math.floor(over ? height - 12 : Math.min(room, Math.max(MIN_ROOM, height * 0.6)))}px`;
}

/** A dialog that doesn't block: Escape, a click or the focus going elsewhere closes it. `id` names its title. */
export function Flyout({ id, title, titleRef, toggle, class: cls, onClose, children }: {
  id: string; title: string; titleRef: RefObject<HTMLHeadingElement>;
  /** The button that opened it: its own click closes. */
  toggle: { current: HTMLElement | null };
  class?: string; onClose: (restoreFocus: boolean) => void; children: ComponentChildren;
}) {
  const ref = useRef<HTMLElement>(null);
  const outside = (t: EventTarget | null) => t instanceof Node && !ref.current?.contains(t) && !toggle.current?.contains(t);
  useLayoutEffect(() => {
    const onResize = () => ref.current && place(ref.current);
    onResize();
    titleRef.current?.focus();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useEffect(() => {
    const onDown = (e: Event) => { if (outside(e.target)) onClose(false); };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);
  return (
    <section ref={ref} class={`issues-panel${cls ? ` ${cls}` : ''}`} role="dialog" aria-labelledby={id}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(true); } }}
      onFocusOut={(e) => { if (outside(e.relatedTarget)) onClose(false); }}>
      <div class="issues-head">
        <h2 id={id} ref={titleRef} tabIndex={-1}>{title}</h2>
        <span class="spacer" />
        <Button kind="icon" title="Close (Esc)" onClick={() => onClose(true)}><Icon name="close" /></Button>
      </div>
      {children}
    </section>
  );
}
