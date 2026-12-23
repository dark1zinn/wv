import { deflateSync } from "node:zlib";
import type { RgbaImage } from "../../core/png.ts";
import { DIACRITICS, PLACEHOLDER } from "./diacritics.ts";
import { wrapTmux } from "./tmux.ts";

/**
 * kitty graphics with Unicode placeholders (PLAN §18.3). Images are transmitted once per id as zlib-compressed RGBA
 * with a virtual placement (`U=1`); the screen then shows them through ordinary cells (U+10EEEE + row/column
 * diacritics) whose 24-bit foreground colour is the image id. Because placements are cells, overlays, tmux redraws
 * and resizes need no cleanup.
 *
 * All graphics output goes through one ordered queue: a chunked transmission must not be interleaved with another
 * graphics command, and the output can refuse a write under pressure (it is retried on the next frame).
 */

/** Base64 bytes per chunk: kitty's limit, and small enough for tmux's per-sequence limit once wrapped. */
export const CHUNK = 4096;
/** Images kept on the terminal; the least recently used one is deleted beyond this. */
export const MAX_IMAGES = 64;
/** Largest image id: ids are 24-bit so they fit a truecolor foreground. */
const MAX_ID = 0xffffff;

/** Writes bytes to the terminal in frame order: false under queue pressure, RangeError when beyond its capacity. */
export type Write = (bytes: Uint8Array) => boolean;

const encoder = new TextEncoder();

/** The foreground colour that addresses image `id` from placeholder cells. */
export function idColor(id: number): `#${string}` {
  return `#${id.toString(16).padStart(6, "0")}`;
}

/** Row `row` of a placement, `cols` cells from column `from`: one placeholder cell per column. */
export function placeholderRow(row: number, cols: number, from = 0): string {
  const r = String.fromCodePoint(PLACEHOLDER, DIACRITICS[row]!);
  let s = "";
  for (let c = from; c < from + cols; c++) s += r + String.fromCodePoint(DIACRITICS[c]!);
  return s;
}

/** The largest placement the diacritics can address. */
export const MAX_CELLS = DIACRITICS.length;

/** The placement id of images that change size on screen: placing them again under it replaces the old placement. */
const MOVING = 1;

/**
 * Escape sequences that transmit `img` as image `id`, displayed through a `cols`×`rows` virtual placement. The first
 * chunk carries the keys, later ones only `m` (and `q`); `m=0` ends it. In tmux each chunk is wrapped on its own.
 * `moving` names the placement, so that `placeSequence` can replace it.
 */
export function transmitChunks(
  img: RgbaImage,
  opts: { id: number; cols: number; rows: number; tmux: boolean; moving?: boolean },
): string[] {
  const p = opts.moving ? `p=${MOVING},` : "";
  const b64 = Buffer.from(deflateSync(img.data)).toString("base64");
  const out: string[] = [];
  for (let at = 0; at < b64.length || at === 0; at += CHUNK) {
    const last = at + CHUNK >= b64.length;
    const keys =
      at === 0
        ? `a=T,U=1,f=32,o=z,t=d,s=${img.width},v=${img.height},i=${opts.id},${p}c=${opts.cols},r=${opts.rows},q=2,m=${last ? 0 : 1}`
        : `q=2,m=${last ? 0 : 1}`;
    const seq = `\x1b_G${keys};${b64.slice(at, at + CHUNK)}\x1b\\`;
    out.push(opts.tmux ? wrapTmux(seq) : seq);
  }
  return out;
}

/** Show the already transmitted image `id` in a `cols`×`rows` box instead of its last one. */
export function placeSequence(id: number, cols: number, rows: number, tmux: boolean): string {
  const seq = `\x1b_Ga=p,U=1,i=${id},p=${MOVING},c=${cols},r=${rows},q=2\x1b\\`;
  return tmux ? wrapTmux(seq) : seq;
}

/** Delete image `id` and free its data. */
export function deleteSequence(id: number, tmux: boolean): string {
  const seq = `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;
  return tmux ? wrapTmux(seq) : seq;
}

/** Ends a chunked transmission that can't be completed: the terminal drops the incomplete image (quietly, `q=2`). */
function abortSequence(tmux: boolean): string {
  const seq = "\x1b_Gq=2,m=0;\x1b\\";
  return tmux ? wrapTmux(seq) : seq;
}

interface Entry {
  id: number;
  /** Size of its placement. */
  cols: number;
  rows: number;
  /** Transmitted (or queued) since the last reset. */
  sent: boolean;
  /** The output can never take one of its chunks: show the fallback instead. */
  failed: boolean;
}

/** Sequences that go out back to back; `next` is the first one not yet accepted. */
interface Job {
  id: number | null;
  /** Places image `id` again: a newer size replaces it while it waits. */
  place?: true;
  seqs: Uint8Array[];
  next: number;
}

/**
 * The image ids on the terminal (an LRU of `MAX_IMAGES`) and the ordered graphics output. `use` is called while
 * painting; `pump` writes what is queued before the frame goes out.
 */
export class KittyImages {
  readonly #tmux: boolean;
  /** By image key, least recently used first. */
  readonly #entries = new Map<string, Entry>();
  readonly #queue: Job[] = [];
  #nextId: number;
  /** Bytes per write; halved when the output reports a write beyond its capacity. */
  #budget = 64 * 1024;

  constructor(opts: { tmux: boolean; random?: () => number }) {
    this.#tmux = opts.tmux;
    // A random base keeps two programs (or two runs inside one tmux pane) from reusing each other's ids.
    this.#nextId = 1 + Math.floor((opts.random ?? Math.random)() * MAX_ID);
  }

  /**
   * The id that shows image `key` in a `cols`×`rows` placement, queueing its transmission when the terminal doesn't
   * have it; null when it can't be sent. `image` is only read when a transmission is queued. With `moving`, another
   * size than last time places the image again without sending it.
   */
  use(key: string, cols: number, rows: number, image: RgbaImage, moving = false): number | null {
    let e = this.#entries.get(key);
    if (e) {
      this.#entries.delete(key);
      this.#entries.set(key, e);
    } else {
      e = { id: this.#allocId(), cols, rows, sent: false, failed: false };
      this.#entries.set(key, e);
      if (this.#entries.size > MAX_IMAGES) this.#evict();
    }
    if (e.failed) return null;
    if (!e.sent) {
      e.sent = true;
      const chunks = transmitChunks(image, {
        id: e.id,
        cols,
        rows,
        tmux: this.#tmux,
        moving,
      });
      this.#queue.push({
        id: e.id,
        seqs: chunks.map((s) => encoder.encode(s)),
        next: 0,
      });
    } else if (moving && (e.cols !== cols || e.rows !== rows)) {
      const seqs = [encoder.encode(placeSequence(e.id, cols, rows, this.#tmux))];
      const { id } = e;
      const waiting = this.#queue.find((j) => j.place && j.id === id && j.next === 0);
      if (waiting) waiting.seqs = seqs;
      else this.#queue.push({ id, place: true, seqs, next: 0 });
    }
    e.cols = cols;
    e.rows = rows;
    return e.id;
  }

  /** Delete image `key` from the terminal: it won't be used soon. */
  drop(key: string): void {
    const e = this.#entries.get(key);
    if (e) this.#remove(key, e);
  }

  /** Nothing left to write. */
  get idle(): boolean {
    return this.#queue.length === 0;
  }

  /** Write queued output in order until it is done (true) or the output is full (false: call again next frame). */
  pump(write: Write): boolean {
    while (this.#queue.length) {
      const job = this.#queue[0]!;
      while (job.next < job.seqs.length) {
        let n = 0;
        let size = 0;
        while (job.next + n < job.seqs.length) {
          const len = job.seqs[job.next + n]!.length;
          if (n > 0 && size + len > this.#budget) break;
          size += len;
          n++;
        }
        const bytes = n === 1 ? job.seqs[job.next]! : concat(job.seqs, job.next, n, size);
        let ok: boolean;
        try {
          ok = write(bytes);
        } catch (e) {
          if (!(e instanceof RangeError)) throw e;
          if (n > 1) {
            this.#budget = Math.max(1, Math.floor(size / 2));
            continue;
          }
          this.#fail(job);
          continue;
        }
        if (!ok) return false;
        job.next += n;
      }
      this.#queue.shift();
    }
    return true;
  }

  /**
   * The terminal lost (or may have lost) our images: after a suspend/resume or a full redraw. Everything is sent again
   * when next used, with the same ids; a transmission cut short is ended first, then restarts from its first chunk.
   */
  reset(): void {
    const head = this.#queue[0];
    const partial = head && head.next > 0 && head.next < head.seqs.length;
    this.#queue.length = 0;
    if (partial)
      this.#queue.push({
        id: null,
        seqs: [encoder.encode(abortSequence(this.#tmux))],
        next: 0,
      });
    for (const e of this.#entries.values()) if (!e.failed) e.sent = false;
  }

  /**
   * Delete every image we placed (leaving the TUI). One write, after ending a transmission in progress; queued
   * transmissions are dropped. Returns whether the output took it.
   */
  deleteAll(write: Write): boolean {
    const head = this.#queue[0];
    const parts: string[] = [];
    if (head && head.next > 0 && head.next < head.seqs.length)
      parts.push(abortSequence(this.#tmux));
    this.#queue.length = 0;
    for (const e of this.#entries.values()) parts.push(deleteSequence(e.id, this.#tmux));
    this.#entries.clear();
    return parts.length === 0 || write(encoder.encode(parts.join("")));
  }

  #allocId(): number {
    const used = new Set<number>();
    for (const e of this.#entries.values()) used.add(e.id);
    let id = this.#nextId;
    while (used.has(id)) id = (id % MAX_ID) + 1;
    this.#nextId = (id % MAX_ID) + 1;
    return id;
  }

  #evict(): void {
    const [key, old] = this.#entries.entries().next().value!;
    this.#remove(key, old);
  }

  #remove(key: string, old: Entry): void {
    this.#entries.delete(key);
    // What hasn't started is dropped; a transmission in progress completes first, since the queue is in order.
    for (let k = this.#queue.length - 1; k >= 0; k--)
      if (this.#queue[k]!.id === old.id && this.#queue[k]!.next === 0) this.#queue.splice(k, 1);
    this.#queue.push({
      id: null,
      seqs: [encoder.encode(deleteSequence(old.id, this.#tmux))],
      next: 0,
    });
  }

  /**
   * A chunk larger than the output can ever take: show the fallback for this image, and when part of it was sent,
   * replace the rest with the sequence that ends the transmission.
   */
  #fail(job: Job): void {
    for (const e of this.#entries.values()) if (e.id === job.id) e.failed = true;
    if (job.next > 0) {
      job.seqs = [encoder.encode(abortSequence(this.#tmux))];
      job.next = 0;
      job.id = null;
    } else job.next = job.seqs.length;
  }
}

function concat(parts: Uint8Array[], from: number, n: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (let i = from; i < from + n; i++) {
    out.set(parts[i]!, at);
    at += parts[i]!.length;
  }
  return out;
}
