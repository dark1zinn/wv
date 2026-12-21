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
