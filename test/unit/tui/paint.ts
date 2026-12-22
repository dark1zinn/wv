import type { RGBA } from "@opentui/core";
import { Canvas, type Rect, type Surface } from "../../../src/tui/components/canvas.ts";
import { paint } from "../../../src/tui/components/screen.ts";
import type { Store } from "../../../src/tui/store/index.ts";

/**
 * A frame buffer stand-in for accessibility checks: it keeps each cell's background, records every foreground and
 * background pair text is drawn with, and reports cells a region draws outside the area it owns.
 */

const hex = (c: RGBA): string =>
  `#${c
    .toInts()
    .slice(0, 3)
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("")}`;

/** Symbols that read as marks, not words: box drawing, blocks, shapes, arrows, dingbats, math, Nerd Font icons. */
const MARK =
  /^[\u2190-\u21ff\u2200-\u22ff\u2300-\u23ff\u2500-\u25ff\u2600-\u27bf\u2900-\u297f\u2039\u203a\u00b7\ue000-\uf8ff\u{f0000}-\u{fffff}]+$/u;

export interface Pair {
  fg: string;
  bg: string;
  /** `text` needs the text ratio; `mark` (borders, bars, icons) the non-text one. */
  kind: "text" | "mark";
  /** What was drawn, for failure messages. */
  sample: string;
}

export interface Stray {
  region: string;
  x: number;
  y: number;
  text: string;
}

export class Recorder implements Surface {
  readonly bg: string[];
  /** The character in each cell (what a screen reader of the frame, or a monochrome terminal, gets). */
  readonly chars: string[];
  readonly pairs = new Map<string, Pair>();
  readonly strays: Stray[] = [];
  /** Glyphs of the active icon set: a draw of exactly one of them is a mark (ascii `*`, `>`, `!`). */
  marks = new Set<string>();
  /** The region drawing now and the cells it owns (null: anywhere, the overlays). */
  region: { name: string; rects: Rect[] } | null = null;

  constructor(
    readonly W: number,
    readonly H: number,
  ) {
    this.bg = Array.from({ length: W * H }, () => "#000000");
    this.chars = Array.from({ length: W * H }, () => " ");
  }

  #own(x: number, y: number, text: string): void {
    const r = this.region;
    if (!r) return;
    if (!r.rects.some((q) => x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h))
      this.strays.push({ region: r.name, x, y, text });
  }

  fillRect(x: number, y: number, w: number, h: number, c: RGBA): void {
    const v = hex(c);
    for (let j = y; j < y + h; j++)
      for (let i = x; i < x + w; i++) {
        this.#own(i, j, "(fill)");
        this.bg[j * this.W + i] = v;
        this.chars[j * this.W + i] = " ";
      }
  }

  drawText(text: string, x: number, y: number, fg: RGBA, bg?: RGBA): void {
    const f = hex(fg);
    const b = bg ? hex(bg) : null;
    const trimmed = text.trim();
    const kind = MARK.test(trimmed) || this.marks.has(trimmed) ? "mark" : "text";
    let cx = x;
    for (const ch of text) {
      const w = Bun.stringWidth(ch);
      for (let k = 0; k < Math.max(1, w); k++) {
        if (cx + k >= this.W) break;
        const at = y * this.W + cx + k;
        if (b) this.bg[at] = b;
        this.chars[at] = k === 0 ? ch : "";
        this.#own(cx + k, y, text);
      }
      if (ch !== " " && cx < this.W) {
        const cell = this.bg[y * this.W + cx]!;
        const key = `${f}/${cell}/${kind}`;
        if (!this.pairs.has(key)) this.pairs.set(key, { fg: f, bg: cell, kind, sample: trimmed });
      }
      cx += w;
    }
  }

  drawImage(): boolean {
    return false;
  }

  /** The frame as text, one line per row. */
  frame(): string {
    const rows: string[] = [];
    for (let y = 0; y < this.H; y++)
      rows.push(this.chars.slice(y * this.W, (y + 1) * this.W).join(""));
    return rows.join("\n");
  }
}

/** Paint the whole screen of `s` onto a fresh recorder. */
export function record(s: Store, rec = new Recorder(s.W, s.H)): Recorder {
  rec.marks = new Set(Object.values(s.glyphs));
  paint(new Canvas(rec, s.theme, s.W, s.H), s);
  return rec;
}
