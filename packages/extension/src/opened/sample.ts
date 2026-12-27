/**
 * CONTRACTS §28.2: made-up traffic to try the panel with, before an app runs. Pure: the host reads the file (`media/sample.har`,
 * beside the sidecar's bundle in the plugin) and gives its text.
 */
import { parseHar } from './har';
import type { OpenedTraffic } from './types';

/** The bar of the panel shows it as the file's name. */
export const SAMPLE_NAME = 'Sample traffic, made up';
/** The file's name in `media/` and beside `sidecar.js`. */
export const SAMPLE_FILE = 'sample.har';

/** `text`: the content of `SAMPLE_FILE`; `id`: from the store of opened files. Throws an OpenFileError when it is no HAR file. */
export function openSample(text: string, id: string): OpenedTraffic {
  return { ...parseHar(text, SAMPLE_NAME, id), name: SAMPLE_NAME, kind: 'sample' };
}
