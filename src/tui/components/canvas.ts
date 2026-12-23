import { type OptimizedBuffer, RGBA, TextAttributes } from "@opentui/core";
import { type Hex, mix } from "../../core/color.ts";
import { LITERAL } from "../theme/glyphs.ts";
import type { Theme, ThemeToken } from "../theme/themes.ts";
import { cells, skipCells, takeCells, truncEnd } from "../text.ts";

/**
 * Immediate-mode drawing on the frame buffer (DemoSpec is a cell-precise canvas spec): every region paints its cells
 * from store state, and registers mouse targets in a per-frame hit map as it goes. Colours are theme tokens or
 * `#rrggbb`; text is clipped to the given width so a region never draws into its neighbour.
 */

/** A theme token or a literal `#rrggbb` (album colours). */
export type Color = ThemeToken | `#${string}`;

export interface TextStyle {
  bg?: Color;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Clip to this many cells (with `…`); default: to the canvas edge. */
  max?: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A mouse target. `x` in handlers is the column of the event; `rect` is the target's area. */
export interface Hit {
  rect: Rect;
  /** Names the target for hover (Zen's controls). */
  id?: string;
  click?(x: number, y: number): void;
  dblclick?(x: number, y: number): void;
  /** Wheel: -1 up, +1 down. */
  wheel?(dir: -1 | 1): void;
  /** Pointer pressed here and moved (held button); `end` on release. */
  drag?(x: number, y: number, end: boolean): void;
}

/** The subset of OptimizedBuffer the canvas draws with. */
export type Surface = Pick<OptimizedBuffer, "drawText" | "fillRect" | "drawImage">;

/** Zen's fades and tinted backgrounds go through many colours: start over rather than keep them all. */
const RGBA_CACHE_MAX = 4096;
const rgbaCache = new Map<string, RGBA>();
function rgba(hex: string): RGBA {
  let c = rgbaCache.get(hex);
  if (!c) {
    if (rgbaCache.size >= RGBA_CACHE_MAX) rgbaCache.clear();
    c = RGBA.fromHex(hex);
    rgbaCache.set(hex, c);
  }
  return c;
}

export class Canvas {
  readonly hits: Hit[] = [];
  /**
   * While set, every fill is recorded in `covers`: the screen sets it for the overlay pass, so art drawn outside the
   * cell grid (sixel, iTerm2) knows what lies on top of it. Every overlay starts by filling its box.
   */
  recordCovers = false;
  readonly covers: Rect[] = [];
  /** Overlay boxes get a thin quiet border (Zen) instead of the heavy accent one. */
  soft = false;
  /** Text is cut at the edges of the screen and of `clip` without a `…` (things that slide in and out of view). */
  hardEdges = false;
  #fade: { alpha: number; bg: (y: number) => Hex } | null = null;
  /** Text stops before this column and row: set by `clip` while a region draws content that must stay inside. */
  #clipRight = Number.POSITIVE_INFINITY;
  #clipBottom = Number.POSITIVE_INFINITY;

  constructor(
    readonly surface: Surface,
    /** Zen swaps in the theme it derives from the cover. */
    public theme: Theme,
    readonly W: number,
    readonly H: number,
  ) {}

  /** The colour of `c` on row `y` (a fade mixes it into that row's background). */
  #ink(c: Color, y: number): RGBA {
    const hex = c.startsWith("#") ? c : this.theme[c as ThemeToken];
    return rgba(this.#fade ? mix(this.#fade.bg(y), hex, this.#fade.alpha) : hex);
  }

  /** Run `draw` with every colour `alpha` (0–1) of the way from the row's background `bg` to what it should be. */
  fade(alpha: number, bg: (y: number) => Hex, draw: () => void): void {
    const before = this.#fade;
    this.#fade = alpha >= 1 ? before : { alpha: Math.max(0, alpha), bg };
    try {
      draw();
    } finally {
      this.#fade = before;
    }
  }

  fill(x: number, y: number, w: number, h: number, bg: Color): void {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(this.W, this.#clipRight, x + w);
    const y1 = Math.min(this.H, this.#clipBottom, y + h);
    if (x1 <= x0 || y1 <= y0) return;
    if (this.#fade)
      for (let j = y0; j < y1; j++) this.surface.fillRect(x0, j, x1 - x0, 1, this.#ink(bg, j));
    else this.surface.fillRect(x0, y0, x1 - x0, y1 - y0, this.#ink(bg, y0));
    if (this.recordCovers) this.covers.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }

  /**
   * Draw `s` at (x, y) in `fg`; returns the width drawn. Without `bg` the cell keeps the background painted under it
   * (OpenTUI blends a transparent bg), so regions fill first and draw text after.
   */
  text(x: number, y: number, s: string, fg: Color, st: TextStyle = {}): number {
    if (y < 0 || y >= Math.min(this.H, this.#clipBottom) || !s) return 0;
    const edge = Math.min(this.W, this.#clipRight);
    let t: string;
    if (this.hardEdges) {
      t = st.max === undefined ? cells(s) : truncEnd(s, st.max);
      if (x < 0) {
        t = skipCells(t, -x);
        x = 0;
      }
      if (x + Bun.stringWidth(t) > edge) t = takeCells(t, edge - x);
    } else t = truncEnd(s, Math.min(st.max ?? Number.POSITIVE_INFINITY, edge - x));
    if (!t) return 0;
    let attr = TextAttributes.NONE;
    if (st.bold) attr |= TextAttributes.BOLD;
    if (st.dim) attr |= TextAttributes.DIM;
    if (st.italic) attr |= TextAttributes.ITALIC;
    if (st.underline) attr |= TextAttributes.UNDERLINE;
    this.surface.drawText(t, x, y, this.#ink(fg, y), st.bg ? this.#ink(st.bg, y) : undefined, attr);
    return Bun.stringWidth(t);
  }

  /** Right-aligned text ending just before column `right`; returns the start column. */
  textR(right: number, y: number, s: string, fg: Color, st: TextStyle = {}): number {
    const t = st.max === undefined ? s : truncEnd(s, st.max);
    const x = right - Bun.stringWidth(t);
    this.text(x, y, t, fg, st);
    return x;
  }

  /** A pane or overlay border: heavy (focused, overlays) or rounded. */
  box(r: Rect, style: { heavy: boolean; color: Color; bg?: Color }): void {
    if (r.w < 2 || r.h < 2) return;
    const b = style.heavy ? LITERAL.heavy : LITERAL.rounded;
    const st = style.bg ? { bg: style.bg } : {};
    const right = r.x + r.w - 1;
    const bottom = r.y + r.h - 1;
    const h = b.h.repeat(r.w - 2);
    this.text(r.x, r.y, b.tl + h + b.tr, style.color, st);
    this.text(r.x, bottom, b.bl + h + b.br, style.color, st);
    for (let y = r.y + 1; y < bottom; y++) {
      this.text(r.x, y, b.v, style.color, st);
      this.text(right, y, b.v, style.color, st);
    }
  }

  /** Run `draw` with text cut at the right and bottom edges of `r` (a pane's content never reaches its border). */
  clip(r: Rect, draw: () => void): void {
    const right = this.#clipRight;
    const bottom = this.#clipBottom;
    this.#clipRight = Math.min(right, r.x + r.w);
    this.#clipBottom = Math.min(bottom, r.y + r.h);
    try {
      draw();
    } finally {
      this.#clipRight = right;
      this.#clipBottom = bottom;
    }
  }

  /** Register a mouse target; later registrations sit on top. */
  hit(h: Hit): void {
    this.hits.push(h);
  }
}

/** The topmost hit containing (x, y), or undefined. With `wheel`, the topmost one that scrolls. */
export function hitAt(hits: readonly Hit[], x: number, y: number, wheel = false): Hit | undefined {
  for (let i = hits.length - 1; i >= 0; i--) {
    const { rect: r } = hits[i]!;
    if (wheel && !hits[i]!.wheel) continue;
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return hits[i];
  }
  return undefined;
}
