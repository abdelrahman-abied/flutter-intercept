import type { StackFrame } from '../protocol';
import { fullFrameLocation, isFrameworkFrame, shortFrameLocation } from '../util';

/** The frames of a call site (CONTRACTS §9.2) or an app error (§26.4); a click opens the line. */
export function StackFrames({ frames, appFrame, onOpen }: { frames: readonly StackFrame[]; appFrame?: number; onOpen: (frame: number) => void }) {
  return (
    <ol class="frames" aria-label="Stack frames">
      {frames.map((f, i) => (
        <li key={i} class={`frame${isFrameworkFrame(f) ? ' framework' : ''}${i === appFrame ? ' app' : ''}`}>
          {f.afterAsyncGap && <div class="async-gap" role="separator">‹asynchronous gap›</div>}
          <button type="button" class="frame-btn" title={`${f.fn || '<anonymous>'}\nOpen ${fullFrameLocation(f)}`} onClick={() => onOpen(i)}>
            <span class="frame-fn">{f.fn || '<anonymous>'}</span>
            <span class="frame-loc">{shortFrameLocation(f)}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}
