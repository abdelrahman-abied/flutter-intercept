/** CONTRACTS §26.7: opening a HAR file or a recording in the panel. No vscode. */
export { MAX_FILE_BYTES, MAX_REQUESTS, OpenFileError, parseHar } from './har';
export { openRecording } from './recording';
export { createOpenedStore, isOpenedId, MAX_OPEN_FILES, type OpenedStore } from './store';
export type { OpenedFile, OpenedTraffic } from './types';
