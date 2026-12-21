import { type BuiltinThemeName, BUILTIN_THEMES } from "./themes.ts";

/**
 * `theme = "auto"` (PLAN §17.5): `NO_COLOR` → mono; else ask the terminal for its background colour (OSC 11) and pick
 * wave or wave-light by luminance; no answer within the timeout → wave (dark).
 *
 * The query runs on the raw stdin BEFORE OpenTUI takes the terminal: a reply that arrived after OpenTUI started would
 * be parsed as key presses. A DA1 query (`CSI c`) follows OSC 11 because every terminal answers DA1: when its reply
 * comes first, the terminal ignored OSC 11 and there is no point waiting out the timeout.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** The parts of `process.stdin` the query needs (a fake in tests). */
export interface QueryInput {
  readonly isTTY?: boolean;
  setRawMode?(on: boolean): unknown;
  readonly isRaw?: boolean;
  on(event: "data", cb: (chunk: Buffer | string) => void): unknown;
  off(event: "data", cb: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface QueryOutput {
  readonly isTTY?: boolean;
  write(s: string): unknown;
}

const OSC11_QUERY = "\x1b]11;?\x1b\\";
const DA1_QUERY = "\x1b[c";
// `ESC ] 11 ; rgb:RRRR/GGGG/BBBB` terminated by BEL or ST; 1–4 hex digits per channel (XParseColor).
/* eslint-disable no-control-regex -- these match terminal escape sequences */
const OSC11_REPLY =
  /\x1b\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})(?:\/[0-9a-f]{1,4})?(?:\x07|\x1b\\)/i;
const DA1_REPLY = /\x1b\[\?[\d;]*c/;
/* eslint-enable no-control-regex */

/** Parse an OSC 11 reply into 0–255 channels; null when `s` holds none. */
export function parseOsc11(s: string): Rgb | null {
  const m = OSC11_REPLY.exec(s);
  if (!m) return null;
  // Scale each channel by its own digit count: "f" and "ffff" are both full intensity.
  const ch = (hex: string) => Math.round((Number.parseInt(hex, 16) / (16 ** hex.length - 1)) * 255);
  return { r: ch(m[1]!), g: ch(m[2]!), b: ch(m[3]!) };
}

/** WCAG relative luminance, 0 (black) … 1 (white). */
export function luminance({ r, g, b }: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/**
 * Ask the terminal for its background colour. Null when stdin/stdout isn't a TTY, the terminal doesn't answer OSC 11,
 * or nothing arrives within `timeoutMs`. Leaves stdin paused and in the raw mode it found.
 */
export async function queryBackground(
  input: QueryInput,
  output: QueryOutput,
  timeoutMs = 100,
): Promise<Rgb | null> {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) return null;
  const wasRaw = input.isRaw ?? false;
  const { promise, resolve } = Promise.withResolvers<Rgb | null>();
  let buf = "";
  const onData = (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("latin1");
    const rgb = parseOsc11(buf);
    if (rgb) resolve(rgb);
    else if (DA1_REPLY.test(buf)) resolve(null);
  };
  const timer = setTimeout(() => resolve(null), timeoutMs);
  input.setRawMode(true);
  input.on("data", onData);
  input.resume();
  try {
    output.write(OSC11_QUERY + DA1_QUERY);
    return await promise;
  } finally {
    clearTimeout(timer);
    input.off("data", onData);
    input.pause();
    input.setRawMode(wasRaw);
  }
}

/** `COLORFGBG="15;0"` (rxvt, Konsole, some others): background is the last field, a 16-colour index. */
export function colorFgBgIsLight(value: string | undefined): boolean | null {
  const bg = Number.parseInt(value?.split(";").at(-1) ?? "", 10);
  if (!Number.isInteger(bg) || bg < 0 || bg > 15) return null;
  // 7 (light grey) and 9–15 except 8 (dark grey) are light backgrounds in the standard palette.
  return bg === 7 || bg >= 9;
}

export interface DetectOptions {
  env: Record<string, string | undefined>;
  input: QueryInput;
  output: QueryOutput;
  timeoutMs?: number;
}

/**
 * Turn the configured `ui.theme` into a concrete theme name. Only `auto` is detected: an explicit theme wins over
 * `NO_COLOR`, as no-color.org asks for user configuration.
 */
export async function resolveThemeName(configured: string, opts: DetectOptions): Promise<string> {
  if (configured !== "auto") return configured;
  if (opts.env.NO_COLOR) return "mono";
  const rgb = await queryBackground(opts.input, opts.output, opts.timeoutMs);
  const light = rgb ? luminance(rgb) > 0.5 : colorFgBgIsLight(opts.env.COLORFGBG);
  return (light ? "wave-light" : "wave") satisfies BuiltinThemeName;
}

/** Every value `ui.theme` accepts without a custom file. */
export const THEME_CHOICES = ["auto", ...BUILTIN_THEMES] as const;
