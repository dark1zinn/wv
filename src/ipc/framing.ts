/** NDJSON framing for the daemon socket (PLAN §11): one JSON-RPC object per line, ≤ 1 MiB each. */

export const MAX_MESSAGE_BYTES = 1024 * 1024;

export class FrameTooLargeError extends Error {
  constructor() {
    super(`message exceeds ${MAX_MESSAGE_BYTES} bytes`);
    this.name = "FrameTooLargeError";
  }
}

/** Splits a byte stream into lines. Feed it socket chunks; it returns every complete line. */
export class LineDecoder {
  #decoder = new TextDecoder();
  #pending = "";

  constructor(readonly maxBytes = MAX_MESSAGE_BYTES) {}

  push(chunk: Uint8Array): string[] {
    this.#pending += this.#decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    let start = 0;
    for (let nl = this.#pending.indexOf("\n"); nl >= 0; nl = this.#pending.indexOf("\n", start)) {
      const line = this.#pending.slice(start, nl);
      start = nl + 1;
      if (Buffer.byteLength(line) > this.maxBytes) throw new FrameTooLargeError();
      if (line.trim() !== "") lines.push(line);
    }
    this.#pending = this.#pending.slice(start);
    // UTF-8 is at most 3 bytes per UTF-16 unit, so only measure once the length makes overflow possible.
    if (
      this.#pending.length * 3 > this.maxBytes &&
      Buffer.byteLength(this.#pending) > this.maxBytes
    ) {
      throw new FrameTooLargeError();
    }
    return lines;
  }
}

export function encodeFrame(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

const encoder = new TextEncoder();

/**
 * Pending output for a non-blocking socket. Kept as bytes: `socket.write` reports how many *bytes* it took, so
 * slicing a string by that count would split multibyte characters and corrupt the stream.
 */
export class Outbox {
  #pending: Uint8Array = new Uint8Array(0);

  push(frame: string) {
    const bytes = encoder.encode(frame);
    if (this.#pending.length === 0) {
      this.#pending = bytes;
      return;
    }
    const merged = new Uint8Array(this.#pending.length + bytes.length);
    merged.set(this.#pending);
    merged.set(bytes, this.#pending.length);
    this.#pending = merged;
  }

  /** Write as much as the socket takes; call again from the socket's `drain` handler. */
  flush(socket: { write(data: Uint8Array): number }) {
    if (this.#pending.length === 0) return;
    const written = socket.write(this.#pending);
    if (written > 0) this.#pending = this.#pending.subarray(written);
  }

  get size(): number {
    return this.#pending.length;
  }
}
