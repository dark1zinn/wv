import type { Rect } from "../components/canvas.ts";
import { wrapTmux } from "./tmux.ts";

/**
 * iTerm2 inline images (PLAN §18.4: iTerm2, WezTerm). The image is not a cell: it is written at a cell position after
 * the frame that left those cells blank, and stays until the cells under it are written again. The art manager decides
 * when; this module builds the bytes. Writes are bracketed by DECSC/DECRC, which also restore the SGR state, so the
 * renderer's idea of the cursor and colours stays true.
 */

/** `png` shown in a `cols`×`rows` cell box, keeping its aspect ratio. */
export function itermImage(png: Uint8Array, cols: number, rows: number, tmux: boolean): string {
  const b64 = Buffer.from(png).toString("base64");
  const seq = `\x1b]1337;File=inline=1;size=${png.length};width=${cols};height=${rows};preserveAspectRatio=1:${b64}\x07`;
  return tmux ? wrapTmux(seq) : seq;
}

/** Write `seq` with the cursor at cell (x, y), then put the cursor and colours back. */
export function itermAt(x: number, y: number, seq: string): string {
  return `\x1b7\x1b[${y + 1};${x + 1}H${seq}\x1b8`;
}

/**
 * Blank `r` with background `bg` (`#rrggbb`): what the renderer already believes is there. Written before a frame, it
 * removes an image the frame is about to stop showing, without the renderer having to rewrite those cells.
 */
export function itermErase(r: Rect, bg: string): string {
  const n = (k: number) => Number.parseInt(bg.slice(k, k + 2), 16);
  let s = `\x1b7\x1b[0;48;2;${n(1)};${n(3)};${n(5)}m`;
  const blank = " ".repeat(r.w);
  for (let y = r.y; y < r.y + r.h; y++) s += `\x1b[${y + 1};${r.x + 1}H${blank}`;
  return `${s}\x1b8`;
}
