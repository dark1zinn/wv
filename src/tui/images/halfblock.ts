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

/** `img` scaled to `w`×`h` pixels, each the average of the ones it covers. */
export function scaleImage(img: RgbaImage, w: number, h: number): RgbaImage {
  if (img.width === w && img.height === h) return img;
  const out = new Uint8Array(w * h * 4);
  const d = img.data;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * img.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * img.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / w));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = y0; sy < y1; sy++)
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * img.width + sx) * 4;
          r += d[i]!;
          g += d[i + 1]!;
          b += d[i + 2]!;
          a += d[i + 3]!;
        }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, data: out };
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
