/** Colour arithmetic on `#rrggbb`, shared by the daemon (cover palettes) and the TUI (Zen's derived themes). */

export type Hex = `#${string}`;

/** `a` moved `t` (0–1) of the way to `b`, per channel. */
export function mix(a: string, b: string, t: number): Hex {
  if (t <= 0) return a as Hex;
  if (t >= 1) return b as Hex;
  const x = Number.parseInt(a.slice(1), 16);
  const y = Number.parseInt(b.slice(1), 16);
  const ch = (shift: number) => {
    const from = (x >> shift) & 255;
    return Math.round(from + (((y >> shift) & 255) - from) * t);
  };
  return `#${((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1)}`;
}

/** Hue 0–360, saturation and lightness 0–1. */
export type Hsl = [h: number, s: number, l: number];

/** `hsl(h, s%, l%)` → `#rrggbb`. */
export function hslHex(h: number, s: number, l: number): Hex {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(v * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** Channels 0–255 → HSL. */
export function rgbToHsl(r: number, g: number, b: number): Hsl {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

export function hexToHsl(hex: string): Hsl {
  const n = Number.parseInt(hex.slice(1), 16);
  return rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255);
}
