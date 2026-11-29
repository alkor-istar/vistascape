/**
 * A byte destination for an animation export (docs/architecture.md rule 12).
 *
 * A writer normally accumulates its container in memory and `finish()` returns
 * the bytes. When the browser can write straight to the user's disk (File
 * System Access), the screen opens the destination before the run and hands the
 * writer a sink instead, so a 9999-frame 4K run never holds the file in RAM.
 *
 * The interface is *positional* rather than append-only because both bundled
 * muxers seek backwards: `webm-muxer` patches cluster sizes, the segment size,
 * the duration and the SeekHead, and `mp4-muxer` patches the `mdat` box (and, in
 * the streaming layout, appends the `moov` at the end). A caller may also
 * overwrite an existing byte range.
 *
 * `close()` commits, `abort()` discards; neither may throw at the caller. A
 * sink is finished exactly once.
 */
export interface AnimationSink {
  /** Bytes written so far (the highest end position). */
  readonly length: number;
  /** Write `data` at absolute byte `position`. */
  write(position: number, data: Uint8Array): void | Promise<void>;
  /** Commit the output and release it. */
  close(): void | Promise<void>;
  /** Discard the output (truncate/remove the partial file). */
  abort(): void | Promise<void>;
}

/**
 * The in-memory sink: a growable byte array that accepts positional writes.
 * It backs the fallback path (no File System Access) and the unit tests; the
 * writers return `toBytes()` instead of streaming.
 */
export class MemoryAnimationSink implements AnimationSink {
  private buffer = new Uint8Array(0);
  private written = 0;
  private closed = false;

  get length(): number {
    return this.written;
  }

  write(position: number, data: Uint8Array): void {
    if (this.closed) throw new Error('the animation sink is closed');
    if (!Number.isFinite(position) || position < 0) {
      throw new Error(`invalid sink position ${position}`);
    }
    const end = position + data.length;
    if (end > this.buffer.length) {
      let capacity = Math.max(1024, this.buffer.length);
      while (capacity < end) capacity *= 2;
      const next = new Uint8Array(capacity);
      next.set(this.buffer);
      this.buffer = next;
    }
    if (data.length > 0) this.buffer.set(data, position);
    if (end > this.written) this.written = end;
  }

  close(): void {
    this.closed = true;
  }

  abort(): void {
    this.buffer = new Uint8Array(0);
    this.written = 0;
    this.closed = true;
  }

  /** The finished bytes, up to the highest written position. */
  toBytes(): Uint8Array {
    return this.buffer.slice(0, this.written);
  }
}
