import { inflateSync } from "node:zlib";

/**
 * Just enough PNG to read back what `Bun.Image(...).png()` writes (it has no raw-pixel output): 8-bit greyscale,
 * grey+alpha, RGB, RGBA and palette images, not interlaced. Used for halfblock art and dominant colours, so images are
 * small; anything else throws.
 */

export interface RgbaImage {
  width: number;
  height: number;
  /** Straight (not premultiplied) RGBA, row-major, `width * height * 4` bytes. */
  data: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Channels per colour type. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function decodePng(bytes: Uint8Array): RgbaImage {
  if (!SIGNATURE.every((b, i) => bytes[i] === b)) throw new Error("not a PNG");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let type = -1;
  let palette: Uint8Array | null = null;
  let alpha: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  for (let at = 8; at + 8 <= bytes.length;) {
    const len = view.getUint32(at);
    const kind = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const body = bytes.subarray(at + 8, at + 8 + len);
    if (kind === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      const depth = body[8];
      type = body[9]!;
      if (depth !== 8 || !(type in CHANNELS) || body[12] !== 0)
        throw new Error(`unsupported PNG (depth ${depth}, type ${type}, interlace ${body[12]})`);
    } else if (kind === "PLTE") palette = body;
    else if (kind === "tRNS") alpha = body;
    else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
    at += 12 + len;
  }
  if (type < 0 || width === 0 || height === 0) throw new Error("PNG without IHDR");
  if (type === 3 && !palette) throw new Error("palette PNG without PLTE");
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = CHANNELS[type]!;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) throw new Error("truncated PNG");
  const px = unfilter(raw, width, height, bpp);
  const out = new Uint8Array(width * height * 4);
  for (let i = 0, o = 0; i < px.length; i += bpp, o += 4) {
    switch (type) {
      case 0:
        out[o] = out[o + 1] = out[o + 2] = px[i]!;
        out[o + 3] = 255;
        break;
      case 4:
        out[o] = out[o + 1] = out[o + 2] = px[i]!;
        out[o + 3] = px[i + 1]!;
        break;
      case 2:
        out[o] = px[i]!;
        out[o + 1] = px[i + 1]!;
        out[o + 2] = px[i + 2]!;
        out[o + 3] = 255;
        break;
      case 6:
        out.set(px.subarray(i, i + 4), o);
        break;
      case 3: {
        const k = px[i]!;
        out[o] = palette![k * 3] ?? 0;
        out[o + 1] = palette![k * 3 + 1] ?? 0;
        out[o + 2] = palette![k * 3 + 2] ?? 0;
        out[o + 3] = alpha?.[k] ?? 255;
        break;
      }
    }
  }
  return { width, height, data: out };
}

/** Undo the per-row filters (PNG spec §9) into tightly packed pixels. */
function unfilter(raw: Uint8Array, width: number, height: number, bpp: number): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const up = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[row + x - bpp]! : 0;
      const b = y > 0 ? out[up + x]! : 0;
      const c = x >= bpp && y > 0 ? out[up + x - bpp]! : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) throw new Error(`bad PNG filter ${filter}`);
      out[row + x] = (raw[src + x]! + pred) & 0xff;
    }
  }
  return out;
}
