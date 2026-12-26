/** Chunks kept as they are before small ones are joined. */
const LOOSE = 32;
const BLOCK = 16 * 1024;

/**
 * Bytes collected piece by piece. A Buffer object costs about 100 bytes, so a peer that sends a message one byte at a
 * time (tiny chunks, one base64 segment per byte) would take many times what is counted: after the first chunks, small
 * ones are copied into blocks.
 */
export class ByteList {
  length = 0;
  private blocks: Buffer[] = [];
  /** The last block while it is being filled, and how far it is. */
  private open?: Buffer;
  private at = 0;

  add(b: Buffer): void {
    this.length += b.length;
    if (this.open) {
      const n = b.copy(this.open, this.at);
      this.at += n;
      if (this.at === this.open.length) this.open = undefined;
      b = b.subarray(n);
    }
    if (!b.length) return;
    if (this.blocks.length < LOOSE || b.length >= BLOCK) return void this.blocks.push(b);
    this.open = Buffer.allocUnsafeSlow(BLOCK);
    this.at = b.copy(this.open);
    this.blocks.push(this.open);
  }

  /** The chunks in order; the list is empty then. */
  take(): Buffer[] {
    const out = this.blocks;
    if (this.open) out[out.length - 1] = this.open.subarray(0, this.at);
    this.blocks = [];
    this.open = undefined;
    this.length = 0;
    return out;
  }

  /** All of it as one Buffer; the list is empty then. */
  join(): Buffer {
    const all = this.take();
    return all.length === 1 ? all[0] : Buffer.concat(all);
  }
}
