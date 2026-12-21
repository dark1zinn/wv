import type { RgbaImage } from "../../core/png.ts";

/**
 * Half-block art (PLAN §18.4): each cell is `▀` with the top pixel as foreground and the bottom pixel as background, so
 * a `cols`×`rows` area shows a `cols`×`2·rows` image. Terminals have no alpha, so pixels are composited over the
 * theme background first.
 */

export const HALF_BLOCK = "▀";

export interface HalfblockCells {
  cols: number;
  rows: number;
  /** Per cell, row-major: top r, g, b, then bottom r, g, b. */
  rgb: Uint8Array;
}

/** Cells for `img` (`cols` wide, an even number of pixels high) over background `bg` (`#rrggbb`). */
export function halfblockCells(img: RgbaImage, bg: string): HalfblockCells {
  const br = Number.parseInt(bg.slice(1, 3), 16);
  const bgg = Number.parseInt(bg.slice(3, 5), 16);
  const bb = Number.parseInt(bg.slice(5, 7), 16);
  const cols = img.width;
  const rows = img.height >> 1;
  const rgb = new Uint8Array(cols * rows * 6);
  const d = img.data;
  const put = (o: number, p: number) => {
    const a = d[p + 3]! / 255;
    rgb[o] = Math.round(d[p]! * a + br * (1 - a));
    rgb[o + 1] = Math.round(d[p + 1]! * a + bgg * (1 - a));
    rgb[o + 2] = Math.round(d[p + 2]! * a + bb * (1 - a));
  };
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const o = (r * cols + c) * 6;
      put(o, (2 * r * cols + c) * 4);
      put(o + 3, ((2 * r + 1) * cols + c) * 4);
    }
  return { cols, rows, rgb };
}
