import { join } from "node:path";
import * as v from "valibot";

/**
 * TUI colour themes (PLAN §17.5, DemoSpec §9.1). PLAN token names plus the demo's extras; every value is `#rrggbb`.
 * Custom themes are TOML token files in `~/.config/wv/themes/<name>.toml` that override a built-in base.
 */

export const THEME_TOKENS = [
  "bg",
  "surface",
  "border",
  "text",
  "text_dim",
  "accent",
  /** Text on an accent background (the mode label, the ` wv ` label). The demo's `modeText`. */
  "accent_text",
  "ok",
  "warn",
  "err",
  "sel_bg",
  "sel_text",
  /** Secondary accent: VISUAL/SELECT mode, counts, which-key keys, sync "changes". */
  "accent2",
  /** Spotify, YouTube Music and Discord brand colours (title chips, S/Y badges). */
  "spot",
  "ytm",
  "disc",
  /** Progress and download bars: done part and remaining part. */
  "bar_done",
  "bar_todo",
  /** The demo's simulated tmux status row (layout `tmux` option). */
  "tmux",
  "tmux_text",
] as const;

export type ThemeToken = (typeof THEME_TOKENS)[number];

export const BUILTIN_THEMES = [
  "wave",
  "wave-light",
  "gruvbox-dark",
  "gruvbox-light",
  "high-contrast",
  "mono",
] as const;
export type BuiltinThemeName = (typeof BUILTIN_THEMES)[number];

export type ThemeColors = Readonly<Record<ThemeToken, string>>;

export type Theme = ThemeColors & {
  /** The configured name (a built-in or a custom file's name). */
  readonly name: string;
  /** Built on `mono`: album glyphs use `text` and the art fallback fills with `border` instead of album hues. */
  readonly mono: boolean;
};

const PALETTES: Record<BuiltinThemeName, ThemeColors> = {
  wave: {
    bg: "#0f1117",
    surface: "#161a23",
    border: "#606a80",
    text: "#d8dee9",
    text_dim: "#7b8496",
    accent: "#5ad4c8",
    accent_text: "#0f1117",
    ok: "#8bd17c",
    warn: "#f0c674",
    err: "#f2777a",
    sel_bg: "#24324a",
    sel_text: "#ffffff",
    accent2: "#a594f9",
    spot: "#1ed760",
    ytm: "#ff6b6b",
    disc: "#8c9eff",
    bar_done: "#5ad4c8",
    bar_todo: "#5a6479",
    tmux: "#2f6f4f",
    tmux_text: "#e8f5ec",
  },
  "wave-light": {
    bg: "#f7f8fa",
    surface: "#eceff4",
    border: "#7d8596",
    text: "#1f2430",
    text_dim: "#5b6475",
    accent: "#0a716b",
    accent_text: "#ffffff",
    ok: "#2f7d32",
    warn: "#8a6100",
    err: "#b3261e",
    sel_bg: "#d3e2ff",
    sel_text: "#0b1020",
    accent2: "#5b43c0",
    spot: "#137a3a",
    ytm: "#b3261e",
    disc: "#4752c4",
    bar_done: "#0a716b",
    bar_todo: "#808899",
    tmux: "#2f6f4f",
    tmux_text: "#ffffff",
  },
  // The colours of https://github.com/morhetz/gruvbox. Too faint there for text, so a little stronger here: red in the
  // dark one, green and yellow in the light one.
  "gruvbox-dark": {
    bg: "#282828",
    surface: "#1d2021",
    border: "#7c6f64",
    text: "#ebdbb2",
    text_dim: "#a89984",
    accent: "#fe8019",
    accent_text: "#282828",
    ok: "#b8bb26",
    warn: "#fabd2f",
    err: "#fb5642",
    sel_bg: "#504945",
    sel_text: "#fbf1c7",
    accent2: "#d3869b",
    spot: "#b8bb26",
    ytm: "#fb5642",
    disc: "#83a598",
    bar_done: "#fe8019",
    bar_todo: "#7c6f64",
    tmux: "#98971a",
    tmux_text: "#282828",
  },
  "gruvbox-light": {
    bg: "#fbf1c7",
    surface: "#f9f5d7",
    border: "#7c6f64",
    text: "#3c3836",
    text_dim: "#665c54",
    accent: "#af3a03",
    accent_text: "#fbf1c7",
    ok: "#746f0d",
    warn: "#966211",
    err: "#9d0006",
    sel_bg: "#d5c4a1",
    sel_text: "#282828",
    accent2: "#8f3f71",
    spot: "#746f0d",
    ytm: "#9d0006",
    disc: "#076678",
    bar_done: "#af3a03",
    bar_todo: "#7c6f64",
    tmux: "#746f0d",
    tmux_text: "#fbf1c7",
  },
  "high-contrast": {
    bg: "#000000",
    surface: "#000000",
    border: "#ffffff",
    text: "#ffffff",
    text_dim: "#d6d6d6",
    accent: "#00ffff",
    accent_text: "#000000",
    ok: "#00ff66",
    warn: "#ffff00",
    err: "#ff7070",
    sel_bg: "#ffffff",
    sel_text: "#000000",
    accent2: "#ffff00",
    spot: "#00ff66",
    ytm: "#ff7070",
    disc: "#aab4ff",
    bar_done: "#ffffff",
    bar_todo: "#6b6b6b",
    tmux: "#ffffff",
    tmux_text: "#000000",
  },
  mono: {
    bg: "#111111",
    surface: "#111111",
    border: "#6a6a6a",
    text: "#e6e6e6",
    text_dim: "#a0a0a0",
    accent: "#e6e6e6",
    accent_text: "#111111",
    ok: "#e6e6e6",
    warn: "#e6e6e6",
    err: "#e6e6e6",
    sel_bg: "#e6e6e6",
    sel_text: "#111111",
    accent2: "#e6e6e6",
    spot: "#e6e6e6",
    ytm: "#e6e6e6",
    disc: "#e6e6e6",
    bar_done: "#e6e6e6",
    bar_todo: "#666666",
    tmux: "#e6e6e6",
    tmux_text: "#111111",
  },
};

/** WCAG 2 relative luminance of `#rrggbb` (0 black to 1 white). */
export function luminance(hex: string): number {
  let sum = 0;
  for (const [i, k] of [
    [1, 0.2126],
    [3, 0.7152],
    [5, 0.0722],
  ] as const) {
    const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    sum += k * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }
  return sum;
}

/** WCAG 2 contrast ratio of two `#rrggbb` colours, 1 to 21 (PLAN §17.5 sets the minimums). */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function isBuiltinTheme(name: string): name is BuiltinThemeName {
  return (BUILTIN_THEMES as readonly string[]).includes(name);
}

/** A built-in theme by name. */
export function builtinTheme(name: BuiltinThemeName): Theme {
  return { ...PALETTES[name], name, mono: name === "mono" };
}

export class ThemeError extends Error {
  constructor(
    readonly file: string,
    readonly issues: string[],
  ) {
    super(`invalid theme ${file}:\n${issues.map((i) => `  ${i}`).join("\n")}`);
    this.name = "ThemeError";
  }
}

const Hex = v.pipe(v.string(), v.regex(/^#[0-9a-fA-F]{6}$/, "expected a colour like #1e90ff"));

/** `base` picks the built-in to start from (default `wave`); every other key is a token. Unknown keys are typos. */
const ThemeFileSchema = v.strictObject({
  base: v.optional(v.picklist(BUILTIN_THEMES), "wave"),
  ...(Object.fromEntries(THEME_TOKENS.map((t) => [t, v.optional(Hex)])) as Record<
    ThemeToken,
    v.OptionalSchema<typeof Hex, undefined>
  >),
});

/** Parse a custom theme file's text. Throws ThemeError on TOML or schema errors. */
export function parseThemeFile(name: string, text: string, file: string): Theme {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(text);
  } catch (e) {
    throw new ThemeError(file, [(e as Error).message]);
  }
  const r = v.safeParse(ThemeFileSchema, raw);
  if (!r.success)
    throw new ThemeError(
      file,
      r.issues.map((i) => `${v.getDotPath(i) ?? "(file)"}: ${i.message}`),
    );
  const { base, ...tokens } = r.output;
  const colors: Record<string, string> = { ...PALETTES[base] };
  for (const [k, val] of Object.entries(tokens))
    if (val !== undefined) colors[k] = val.toLowerCase();
  return { ...(colors as ThemeColors), name, mono: base === "mono" };
}

/**
 * Resolve a concrete theme name (not `auto`; see detect.ts): a built-in, or `<themesDir>/<name>.toml`.
 * Throws ThemeError when the custom file is missing or invalid.
 */
export async function loadTheme(name: string, themesDir: string): Promise<Theme> {
  if (isBuiltinTheme(name)) return builtinTheme(name);
  // The name comes from config; a path separator would read outside the themes directory.
  if (!/^[\w.-]+$/.test(name) || name.startsWith("."))
    throw new ThemeError(name, [`theme names are file names in ${themesDir}`]);
  const file = join(themesDir, `${name}.toml`);
  const f = Bun.file(file);
  if (!(await f.exists()))
    throw new ThemeError(file, [
      `no such theme; built-ins: auto, ${BUILTIN_THEMES.join(", ")}, or create ${file}`,
    ]);
  return parseThemeFile(name, await f.text(), file);
}
