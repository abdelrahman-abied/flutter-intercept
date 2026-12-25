// CONTRACTS §25.2: bodies as pictures, files and multipart parts, with "Open" / "Save…" (§25.3). The host is only told
// which body or part is meant (`saveBody` / `openBody`): it reads the bytes, chooses the name and asks where to save.
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { MultipartPart } from '@flutter-intercept/proxy/multipart';
import { parseMultipart } from '@flutter-intercept/proxy/multipart';
import { useApp } from '../context';
import type { Body } from '../protocol';
import {
  bodyBytes, bodyName, canOpen, imageSrc, multipartProblem, partView, PARTS_SHOWN, svgBudget, svgSrc, TYPE_NAME,
  type BodyPreviewKind, type SniffedType, type SvgBudget,
} from '../preview';
import { bodyByteLength, formatBytes, type Headers } from '../util';
import { Icon } from './Icon';

/** Which body of which exchange: what `saveBody` / `openBody` need, and the time its tokens are compared with. */
export interface BodyFile { id: string; side: 'request' | 'response'; url: string; at: number }

/**
 * "Open" (only for types the host opens, never for a cut body) and "Save…". `what` ends their accessible names:
 * several of them can be on screen.
 */
export function FileActions({ file, part, type, truncated, what }: {
  file: BodyFile; part?: number; type?: SniffedType; truncated?: boolean; what: string;
}) {
  const { post } = useApp();
  const target = { id: file.id, side: file.side, ...(part !== undefined ? { part } : {}) };
  return (
    <span class="file-actions-inline">
      {canOpen(type) && !truncated && (
        <button type="button" class="btn btn-secondary" aria-label={`Open ${what}`} title={`Open a temporary copy (${TYPE_NAME[type]})`}
          onClick={() => post({ type: 'openBody', ...target })}>
          Open
        </button>
      )}
      <button type="button" class="btn btn-secondary" aria-label={`Save… ${what}`}
        title={truncated ? 'Save what was kept (the body was cut at 5 MB) to a file' : 'Save to a file, as the app got or sent it (decoded)'}
        onClick={() => post({ type: 'saveBody', ...target })}>
        Save…
      </button>
    </span>
  );
}

/** Preview / Source of a body that is text too. */
export function PreviewSwitch({ source, onChange, label }: { source: boolean; onChange: (source: boolean) => void; label: string }) {
  return (
    <div class="seg small" role="group" aria-label={label}>
      <button type="button" class="seg-btn" aria-pressed={!source} onClick={() => onChange(false)}>Preview</button>
      <button type="button" class="seg-btn" aria-pressed={source} onClick={() => onChange(true)}>Source</button>
    </div>
  );
}

/** An image on a neutral pattern (it may be see-through), with its size in pixels once it is loaded. */
export function ImagePreview({ src, alt, vector }: { src: string; alt: string; vector?: boolean }) {
  const [state, setState] = useState<{ src: string; size?: string; failed?: true } | undefined>();
  const now = state?.src === src ? state : undefined;
  if (now?.failed) return <div class="msg warn preview-failed">This image can't be drawn: it is damaged, or its format isn't supported here.</div>;
  return (
    <figure class="preview-box">
      <img class="preview" alt={alt} src={src}
        onLoad={(e) => {
          const img = e.target as HTMLImageElement;
          // An SVG has no pixels of its own.
          if (!vector && img.naturalWidth) setState({ src, size: `${img.naturalWidth} × ${img.naturalHeight} px` });
        }}
        onError={() => setState({ src, failed: true })} />
      {now?.size && <figcaption class="muted">{now.size}</figcaption>}
    </figure>
  );
}

function PdfCard({ body, file, name }: { body: Body; file?: BodyFile; name: string }) {
  const size = bodyByteLength(body)!;
  return (
    <div class="file-card">
      <Icon name="file" />
      <div class="file-main">
        <strong class="file-name">{name}</strong>
        <span class="muted" title={`${size.toLocaleString('en-US')} bytes`}>{TYPE_NAME.pdf} · {formatBytes(size)}</span>
      </div>
      {file && <FileActions file={file} type="pdf" what={name} />}
    </div>
  );
}

/** The preview itself, or the reason why there is none. `file` is absent when the shown bytes are not the host's (edits). */
export function BodyPreview({ kind, body, contentType, headers, file, id }: {
  kind: BodyPreviewKind; body: Body; contentType: string | undefined; headers: Headers | undefined; file?: BodyFile; id: string;
}) {
  const src = useMemo(
    () => (kind.blocked ? '' : kind.kind === 'svg' ? svgSrc(body) : kind.kind === 'image' ? imageSrc(kind.mime!, body.text) : ''),
    [id, kind.kind, kind.mime, kind.blocked, body.text, body.encoding],
  );
  if (kind.blocked) return <div class="msg info preview-blocked" role="note">{kind.blocked}</div>;
  switch (kind.kind) {
    case 'svg': return <ImagePreview src={src} alt="Image preview" vector />;
    case 'image': return <ImagePreview src={src} alt="Image preview" />;
    case 'pdf': return <PdfCard body={body} file={file} name={bodyName(file?.url, headers, 'document.pdf')} />;
    case 'multipart': return <MultipartView key={id} body={body} contentType={contentType} file={file} />;
  }
}

// ---------------------------------------------------------------- multipart

function MultipartView({ body, contentType, file }: { body: Body; contentType: string | undefined; file?: BodyFile }) {
  // Parsed for the exchange on screen only; a re-sent exchange with the same body is not parsed again.
  const read = useMemo(() => {
    const bytes = bodyBytes(body);
    return bytes && { bytes, budget: svgBudget(), ...parseMultipart(bytes, contentType) };
  }, [body.text, body.encoding, contentType]);
  const [all, setAll] = useState(false);
  const parts = read?.parts ?? [];
  const problem = !read ? 'malformed' : read.problem;
  const shown = all ? parts : parts.slice(0, PARTS_SHOWN);
  const list = useRef<HTMLOListElement>(null);
  // The button is gone: the keyboard goes on where the new parts start.
  useLayoutEffect(() => { if (all) (list.current?.children[PARTS_SHOWN] as HTMLElement | undefined)?.focus(); }, [all]);
  return (
    <div class="multipart">
      <div class="parts-count muted">{parts.length.toLocaleString('en-US')} part{parts.length === 1 ? '' : 's'}</div>
      {problem && <div class="msg warn parts-problem" role="note">{multipartProblem(problem, parts.length)}</div>}
      {parts.length > 0 && (
        <ol ref={list} class="parts" aria-label="Parts">
          {shown.map((p) => <PartRow key={p.index} part={p} bytes={read!.bytes} budget={read!.budget} file={file} />)}
        </ol>
      )}
      {parts.length > shown.length && (
        <button type="button" class="link parts-all" onClick={() => setAll(true)}>Show all ({parts.length.toLocaleString('en-US')})</button>
      )}
    </div>
  );
}

function PartRow({ part, bytes, budget, file }: { part: MultipartPart; bytes: Uint8Array; budget: SvgBudget; file?: BodyFile }) {
  const view = useMemo(() => partView(bytes, part, budget), [bytes, part]);
  const [source, setSource] = useState(false);
  const size = part.end - part.start;
  const what = part.filename || part.name || `part ${part.index + 1}`;
  const type = 'type' in view ? view.type : undefined;
  return (
    <li class="part" tabIndex={-1}>
      <div class="part-line">
        {part.name
          ? <strong class="part-name">{part.name}</strong>
          : <span class="part-name muted">part {part.index + 1}, no name</span>}
        {/* An empty file field of a form is sent with an empty file name. */}
        {part.filename !== undefined && (part.filename ? <span class="part-file">{part.filename}</span> : <span class="muted">{size ? 'no file name' : 'no file chosen'}</span>)}
        {part.contentType && <span class="part-type muted" title={part.headers.map(([n, v]) => `${n}: ${v}`).join('\n')}>{part.contentType}</span>}
        <span class="muted">{formatBytes(size)}</span>
        <span class="spacer" />
        {view.kind === 'svg' && view.text !== undefined && <PreviewSwitch source={source} onChange={setSource} label={`View of ${what}`} />}
        {file && size > 0 && <FileActions file={file} part={part.index} type={type} what={what} />}
      </div>
      {'note' in view && view.note && <div class="hint">{view.note}</div>}
      {view.kind === 'text' || (view.kind === 'svg' && source)
        ? <pre class="code part-text" tabIndex={0} aria-label={`Text of ${what}`}>{view.text}</pre>
        : view.kind === 'image' || view.kind === 'svg' ? <ImagePreview src={view.src} alt={`Preview of ${what}`} vector={view.kind === 'svg'} />
        : view.kind === 'long-text' ? <div class="hint">Text over 64 kB isn't shown here. Save it to read it.</div>
        : null}
    </li>
  );
}
