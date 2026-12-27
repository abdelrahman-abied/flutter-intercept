/** CONTRACTS §26.7: a HAR file or a recording shown in the panel, apart from live traffic. No vscode. */
import type { Exchange } from '@flutter-intercept/proxy';

export interface OpenedFile {
  id: string;
  /** Base name of the file, or the recording's name. */
  name: string;
  kind: 'har' | 'recording' | 'sample';
  count: number;
  /** Entries that could not be read. */
  skipped: number;
  /** ≤ 5 readable sentences, never file content. */
  problems: string[];
}

export interface OpenedTraffic extends OpenedFile {
  /** Ids `open-<fileId>-<n>`: never those of live traffic. */
  exchanges: Exchange[];
}
