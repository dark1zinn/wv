import { type Hex, hexToHsl, hslHex, mix } from "../../core/color.ts";
import type { CoverPaletteView } from "../../ipc/protocol.ts";
import { contrastRatio, luminance, type Theme } from "./themes.ts";

/**
 * Zen's colours: a vertical gradient, an accent and a text colour, tinted by the playing track's cover (or taken from
 * the theme), and the full token set derived from them, so everything that draws with theme tokens works on it.
 */

export interface ZenPalette {
  /** Background of the first and the last row. */
  top: Hex;
  bottom: Hex;
  accent: Hex;
  text: Hex;
  light: boolean;
}

/** The accent is the current lyrics line: it must read on both ends of the gradient. */
const MIN_ACCENT = 4.5;
const MIN_ACCENT_HIGH = 7;
const LIGHTNESS_STEP = 0.025;

/** The built-in `high-contrast`, or a custom theme like it: pure text on black. */
const isHighContrast = (t: Theme) => t.bg === "#000000" && contrastRatio(t.text, t.bg) >= 20;

/** `fg` made lighter (`dir` 1) or darker (-1) until it reaches `ratio` on every background. */
export function ensureContrast(
  fg: string,
  backgrounds: readonly string[],
  ratio: number,
  dir: 1 | -1,
): Hex {
  const [h, s, start] = hexToHsl(fg);
  let out = fg as Hex;
  for (let l = start; backgrounds.some((b) => contrastRatio(out, b) < ratio);) {
    if (l <= 0 || l >= 1) break;
    l = Math.max(0, Math.min(1, l + dir * LIGHTNESS_STEP));
    out = hslHex(h, s, l);
  }
  return out;
}

/** The palette for a cover (null: none, or not known) on `theme`; `background` is `ui.zen.background`. */
export function zenPalette(
  cover: CoverPaletteView | null,
  theme: Theme,
  background: "cover" | "theme",
): ZenPalette {
  const light = luminance(theme.bg) > 0.4;
  const p = colors(background === "cover" ? cover : null, theme, light);
  const min = isHighContrast(theme) ? MIN_ACCENT_HIGH : MIN_ACCENT;
  return { ...p, accent: ensureContrast(p.accent, [p.top, p.bottom], min, light ? -1 : 1) };
}

function colors(cover: CoverPaletteView | null, theme: Theme, light: boolean): ZenPalette {
  if (theme.mono)
    return { top: "#1d1d1d", bottom: "#0b0b0b", accent: "#e6e6e6", text: "#ededed", light: false };
  if (!cover)
    return {
      top: theme.surface as Hex,
      bottom: theme.bg as Hex,
      accent: theme.accent as Hex,
      text: theme.text as Hex,
      light,
    };
  const { hue, sat, accentHue, accentSat } = cover;
  if (isHighContrast(theme))
    return {
      top: "#000000",
      bottom: "#000000",
      accent: hslHex(accentHue, accentSat, 0.72),
      text: "#ffffff",
      light: false,
    };
  if (light)
    return {
      top: hslHex(hue, sat * 0.7, 0.94),
      bottom: hslHex(hue, sat * 0.55, 0.86),
      accent: hslHex(accentHue, accentSat, 0.36),
      text: "#15171c",
      light,
    };
  return {
    top: hslHex(hue, sat * 0.65, 0.2),
    bottom: hslHex(hue, sat * 0.55, 0.06),
    accent: hslHex(accentHue, accentSat, 0.66),
    text: "#f3f4f6",
    light,
  };
}

/** `a` crossfaded `t` of the way to `b`. */
export function mixPalette(a: ZenPalette, b: ZenPalette, t: number): ZenPalette {
  return {
    top: mix(a.top, b.top, t),
    bottom: mix(a.bottom, b.bottom, t),
    accent: mix(a.accent, b.accent, t),
    text: mix(a.text, b.text, t),
    light: b.light,
  };
}

/** Fainter than this, text is decoration. */
const MIN_FAINT = 3;

/** `fg` faded up to `t` of the way into the background, but never past what can still be read. */
export function faint(fg: string, bg: string, t: number): Hex {
  for (; t > 0; t -= 0.05) {
    const out = mix(fg, bg, t);
    if (contrastRatio(out, bg) >= MIN_FAINT) return out;
  }
  return fg as Hex;
}

/** Panels and the dock sit on the gradient as a slightly lighter (on light themes darker) sheet. */
export const sheet = (rowBg: string, light: boolean): Hex =>
  light ? mix(rowBg, "#000000", 0.05) : mix(rowBg, "#ffffff", 0.075);

/** The token set everything on Zen's background draws with. */
export function zenTokens(p: ZenPalette, base: Theme): Theme {
  const { light: L, text, accent } = p;
  const bg = mix(p.top, p.bottom, 0.5);
  return {
    name: base.name,
    mono: base.mono,
    bg,
    surface: mix(bg, L ? "#000000" : "#ffffff", L ? 0.05 : 0.07),
    border: mix(text, bg, 0.7),
    text,
    text_dim: mix(text, bg, 0.4),
    accent,
    accent_text: L ? "#ffffff" : "#0f1117",
    ok: base.mono ? text : L ? "#2f7d32" : "#8bd17c",
    warn: base.mono ? text : L ? "#8a6100" : "#f0c674",
    err: base.mono ? text : L ? "#b3261e" : "#ff8f8f",
    sel_bg: mix(accent, bg, 0.76),
    sel_text: text,
    accent2: base.mono ? text : L ? "#5b43c0" : "#c3b5ff",
    spot: base.mono ? text : L ? "#137a3a" : "#1ed760",
    ytm: base.mono ? text : L ? "#b3261e" : "#ff6b6b",
    disc: base.mono ? text : L ? "#4752c4" : "#8c9eff",
    bar_done: accent,
    bar_todo: mix(text, bg, 0.74),
    tmux: base.tmux,
    tmux_text: base.tmux_text,
  };
}
