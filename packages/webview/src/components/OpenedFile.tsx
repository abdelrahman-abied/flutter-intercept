// CONTRACTS §26.7: a HAR file or a recording in the list instead of live traffic. The file's name is somebody else's text:
// isolated, so that a right-to-left one can't turn our words around.
import { useState } from 'preact/hooks';
import { useApp } from '../context';
import { shownFile } from '../state';
import { Button, MenuButton, type MenuItem } from './bits';
import { focusFilter } from './Flyout';
import { Icon } from './Icon';

const requests = (n: number) => `${n.toLocaleString('en-US')} request${n === 1 ? '' : 's'}`;

/** Above the list: what is shown isn't live, and the way back. */
export function FileBar() {
  const { state } = useApp();
  const view = shownFile(state);
  return view ? <Bar key={view.file.id} view={view} /> : null;
}

function Bar({ view }: { view: NonNullable<ReturnType<typeof shownFile>> }) {
  const { state, dispatch, post } = useApp();
  const [details, setDetails] = useState(false);
  const { file, loading } = view;
  const arrived = state.insight.live?.arrived ?? 0;
  const notes = file.skipped > 0 || file.problems.length > 0;
  const about = `${loading ? `loading ${view.exchanges.length.toLocaleString('en-US')} of ${requests(file.count)}…` : requests(file.count)}, ${file.kind === 'har' ? 'HAR file' : 'recording'}`;
  return (
    <div class="file-bar" role="group" aria-label="Opened file">
      <div class="file-bar-line">
        <Icon name="folder" />
        <span class="file-bar-text" title={`${file.name} · ${about}`}>
          <span class="sr-only" role="status">An opened file is shown, not live traffic.</span>
          <strong><bdi>{file.name}</bdi></strong>
          <span class="muted"> · {about}</span>
        </span>
        {notes && (
          <button type="button" class="link" aria-expanded={details} onClick={() => setDetails(!details)}
            title="What couldn't be read in this file">
            {file.skipped > 0 ? `${file.skipped.toLocaleString('en-US')} skipped` : 'Notes'} <Icon name="chevronDown" />
          </button>
        )}
        <Button kind="primary" onClick={() => { dispatch({ type: 'showFile' }); focusFilter(); }}
          title="Show the app's live traffic again; the file stays open">
          Back to live{arrived > 0 && <span class="file-new"> · {arrived.toLocaleString('en-US')} new</span>}
        </Button>
        <Button kind="icon" title="Close this file" onClick={() => { post({ type: 'closeTrafficFile', id: file.id }); focusFilter(); }}>
          <Icon name="close" />
        </Button>
      </div>
      {notes && details && (
        <div class="file-notes">
          {file.skipped > 0 && <div>{file.skipped === 1 ? 'One entry' : `${file.skipped.toLocaleString('en-US')} entries`} couldn't be read and {file.skipped === 1 ? 'is' : 'are'} not listed.</div>}
          {file.problems.length > 0 && <ul>{file.problems.map((p, i) => <li key={i} dir="auto">{p}</li>)}</ul>}
        </div>
      )}
    </div>
  );
}

/** Next to Export: opens a file; with files open it is the menu that switches between them and live traffic. */
export function OpenFileControl() {
  const { state, dispatch, post } = useApp();
  const { files, shownFile: shown } = state.insight;
  const open = () => post({ type: 'openTrafficFile' });
  const title = 'Open a HAR file here to read, filter and compare its requests, or mock them. Live traffic goes on.';
  if (!files.length) {
    return <Button class="open-file" onClick={open} title={title}><Icon name="folder" /> <span class="tb-word">Open file…</span></Button>;
  }
  const items: MenuItem[] = [
    ...(shown !== undefined ? [{ label: 'Live traffic', title: 'Show the app\'s live traffic', onSelect: () => dispatch({ type: 'showFile' }) }] : []),
    ...files.filter((f) => f.file.id !== shown).map(({ file }) => ({
      label: file.name, title: `Show ${requests(file.count)} of this file`,
      onSelect: () => { dispatch({ type: 'setView', view: 'traffic' }); dispatch({ type: 'showFile', id: file.id }); },
    })),
    { label: 'Open file…', title, onSelect: open, separatorBefore: true },
  ];
  return (
    <MenuButton label="Opened files" class="open-file" items={items} title="Switch between live traffic and the opened files, or open another">
      <Icon name="folder" /> <span class="tb-word">Files</span><span class="count">{files.length}</span> <Icon name="chevronDown" />
    </MenuButton>
  );
}
