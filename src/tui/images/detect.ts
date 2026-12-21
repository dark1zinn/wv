import type { Config } from "../../core/config/schema.ts";
import type { QueryInput, QueryOutput } from "../theme/detect.ts";
import {
  enableTmuxPassthrough,
  systemTmuxRunner,
  type TmuxHints,
  tmuxHints,
  type TmuxRunner,
  tmuxPassthrough,
  wrapTmux,
} from "./tmux.ts";
import type { ImageCaps, ImageProtocol } from "./types.ts";

/**
 * Terminal image support (PLAN §18.1). Runs once before OpenTUI takes stdin, like the theme's OSC 11 query, so no reply
 * reaches OpenTUI's key parser.
 *
 * One write probes everything: a kitty graphics query (`a=q`, answered only by terminals with the protocol), `CSI 16 t`
 * for the cell size and DA1 last. Terminals answer in order and every terminal answers DA1, so outside tmux the DA1
 * reply ends the probe: anything the terminal was going to say has arrived.
 *
 * Our kitty renderer places images with Unicode placeholders. Answering the query proves the graphics protocol, not
 * placeholder support: WezTerm and Konsole answer OK and then show the placeholder cells as text. So kitty is chosen
 * only for terminals known to implement placeholders (kitty, Ghostty); any other terminal that answers falls through
 * to the next protocol.
 *
 * Inside tmux, `auto` picks kitty placeholders or text (halfblock/none), never sixel or iTerm2: those images aren't
 * grid cells, so tmux can't move them on a split or redraw them after a window switch.
 */

type Terminal = "kitty" | "ghostty" | "wezterm" | "iterm" | "konsole" | "foot";

const TERMINAL_NAMES: Record<Terminal, string> = {
  kitty: "kitty",
  ghostty: "Ghostty",
  wezterm: "WezTerm",
  iterm: "iTerm2",
  konsole: "Konsole",
  foot: "foot",
};

/** Terminals whose kitty implementation includes Unicode placeholders. */
const PLACEHOLDERS: Partial<Record<Terminal, true>> = {
  kitty: true,
  ghostty: true,
};
/** Terminals that draw iTerm2 inline images (OSC 1337 File=). */
const ITERM_INLINE: Partial<Record<Terminal, true>> = {
  iterm: true,
  wezterm: true,
};

/** `XTVERSION`-style names tmux stores as `client_termtype`, or a TERM value. */
function fromName(name: string | undefined): Terminal | null {
  if (!name) return null;
  if (/^(xterm-)?kitty\b/i.test(name)) return "kitty";
  if (/ghostty/i.test(name)) return "ghostty";
  if (/wezterm/i.test(name)) return "wezterm";
  if (/iterm/i.test(name)) return "iterm";
  if (/konsole/i.test(name)) return "konsole";
  if (/^foot\b/i.test(name)) return "foot";
  return null;
}

function fromEnv(env: Record<string, string | undefined>): Terminal | null {
  // TERM_PROGRAM and TERM are set by the terminal itself; the marker variables below are inherited by anything
  // started from it (another terminal included), so they come last.
  const named = fromName(env.TERM_PROGRAM) ?? fromName(env.TERM);
  if (named) return named;
  if (env.LC_TERMINAL === "iTerm2") return "iterm";
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (env.GHOSTTY_RESOURCES_DIR) return "ghostty";
  if (env.WEZTERM_PANE || env.WEZTERM_EXECUTABLE) return "wezterm";
  if (env.KONSOLE_VERSION) return "konsole";
  return null;
}

/**
 * The terminal the user is looking at. In tmux the process environment describes whatever terminal started the
 * server, so the attached client's names and the session environment (`update-environment`) are asked first.
 */
function identifyTerminal(
  env: Record<string, string | undefined>,
  hints: TmuxHints | null,
): Terminal | null {
  if (hints) {
    const t = fromName(hints.termtype) ?? fromName(hints.termname) ?? fromEnv(hints.env);
    if (t) return t;
  }
  return fromEnv(env);
}

/**
 * Whether the terminal's kitty graphics include Unicode placeholders, as far as the environment and tmux tell; null
 * when the terminal isn't recognised.
 */
export function hasPlaceholders(
  env: Record<string, string | undefined>,
  hints: TmuxHints | null,
): boolean | null {
  const t = identifyTerminal(env, hints);
  return t === null ? null : PLACEHOLDERS[t] === true;
}

const CELL_QUERY = "\x1b[16t";
const DA1_QUERY = "\x1b[c";
/** DSR "status report": answered `CSI 0 n` by every VT100-compatible terminal; used as an end marker through tmux. */
const DSR_QUERY = "\x1b[5n";
/* eslint-disable no-control-regex -- these match terminal escape sequences */
const DA1_REPLY = /\x1b\[\?([\d;]*)c/;
const DSR_REPLY = /\x1b\[0n/;
const CELL_REPLY = /\x1b\[6;(\d+);(\d+)t/g;
const GRAPHICS_REPLY = /\x1b_G([^;\x1b]*);([^\x1b]*)\x1b\\/g;
/* eslint-enable no-control-regex */

interface ProbeResult {
  /** Some reply arrived (DA1 at least): the terminal is listening. */
  answered: boolean;
  kitty: boolean;
  /** DA1 lists attribute 4. Only read outside tmux: in tmux it is tmux's own DA1. */
  sixel: boolean;
  cell: ImageCaps["cell"];
}

/** Everything one reply buffer says. The last cell-size reply wins: in tmux the outer terminal's comes after tmux's. */
function parseReplies(buf: string, kittyId: number | null): ProbeResult {
  const da1 = DA1_REPLY.exec(buf);
  let kitty = false;
  if (kittyId !== null) {
    for (const m of buf.matchAll(GRAPHICS_REPLY)) {
      if (m[1]!.split(",").includes(`i=${kittyId}`) && m[2] === "OK") kitty = true;
    }
  }
  let cell: ImageCaps["cell"] = null;
  for (const m of buf.matchAll(CELL_REPLY)) {
    const height = Number(m[1]);
    const width = Number(m[2]);
    if (height > 0 && width > 0) cell = { width, height };
  }
  return {
    answered: da1 !== null || kitty || cell !== null,
    kitty,
    sixel: da1 !== null && da1[1]!.split(";").includes("4"),
    cell,
  };
}

/**
 * Write `query` and collect replies until DA1 (plus the DSR marker when `waitMarker`) arrives or `timeoutMs` passes.
 * Leaves stdin paused and in the raw mode it found.
 */
async function probe(
  input: QueryInput,
  output: QueryOutput,
  query: string,
  kittyId: number | null,
  waitMarker: boolean,
  timeoutMs: number,
): Promise<ProbeResult> {
  const wasRaw = input.isRaw ?? false;
  const { promise, resolve } = Promise.withResolvers<void>();
  let buf = "";
  const onData = (chunk: Buffer | string) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("latin1");
    if (DA1_REPLY.test(buf) && (!waitMarker || DSR_REPLY.test(buf))) resolve();
  };
  const timer = setTimeout(resolve, timeoutMs);
  input.setRawMode?.(true);
  input.on("data", onData);
  input.resume();
  try {
    output.write(query);
    await promise;
    return parseReplies(buf, kittyId);
  } finally {
    clearTimeout(timer);
    input.off("data", onData);
    input.pause();
    input.setRawMode?.(wasRaw);
  }
}

export interface DetectImagesOptions {
  images: Config["ui"]["images"];
  /** `ui.show_art`: off → no probe at all. */
  showArt: boolean;
  env: Record<string, string | undefined>;
  stdin: QueryInput;
  stdout: QueryOutput;
  /** tmux command runner; defaults to the real tmux with `env`. */
  run?: TmuxRunner;
  timeoutMs?: number;
}

interface PassthroughState {
  ok: boolean;
  /** We turned it on for this pane. */
  enabled: boolean;
  /** Why graphics can't pass, for the detail line. */
  reason: string;
}

async function resolvePassthrough(
  mode: Config["ui"]["images"]["tmux_passthrough"],
  run: TmuxRunner,
): Promise<PassthroughState> {
  if (mode === "off")
    return {
      ok: false,
      enabled: false,
      reason: "ui.images.tmux_passthrough is off",
    };
  if (mode === "force") return { ok: true, enabled: false, reason: "" };
  const pt = await tmuxPassthrough(run);
  if (pt === "on" || pt === "all") return { ok: true, enabled: false, reason: "" };
  if (await enableTmuxPassthrough(run)) return { ok: true, enabled: true, reason: "" };
  return {
    ok: false,
    enabled: false,
    reason: pt === null ? "tmux has no allow-passthrough (3.3+)" : "tmux allow-passthrough is off",
  };
}

/** Decide how album art is drawn. Never throws: every failure ends in a weaker protocol with the reason in `detail`. */
export async function detectImages(opts: DetectImagesOptions): Promise<ImageCaps> {
  const { images, env, stdin, stdout } = opts;
  const tmux = !!env.TMUX;
  const timeoutMs = opts.timeoutMs ?? 200;
  const caps = (
    protocol: ImageProtocol,
    detail: string,
    cell: ImageCaps["cell"] = null,
  ): ImageCaps => ({ protocol, tmux, detail, cell });

  if (!opts.showArt) return caps("none", "none: art is off (ui.show_art)");
  if (!stdin.isTTY || !stdout.isTTY) return caps("none", "none: not a terminal");
  const explicit = images.protocol === "auto" ? null : images.protocol;
  if (explicit === "none" || explicit === "halfblock")
    return caps(explicit, `${explicit}: set by ui.images.protocol`);

  const run = opts.run ?? systemTmuxRunner(env);
  const [pass, hints] = tmux
    ? await Promise.all([
        resolvePassthrough(images.tmux_passthrough, run),
        explicit === "kitty" || explicit === "iterm" ? null : tmuxHints(run),
      ])
    : [{ ok: true, enabled: false, reason: "" }, null];
  const via = tmux ? ` via tmux passthrough${pass.enabled ? " (enabled for this pane)" : ""}` : "";
  const truecolor = /^(truecolor|24bit)$/.test(env.COLORTERM ?? hints?.env.COLORTERM ?? "");
  const fallback = (reason: string): ImageCaps =>
    truecolor
      ? caps("halfblock", `halfblock: ${reason}`)
      : caps("none", `none: ${reason}; no truecolor (COLORTERM)`);

  if (explicit) {
    // kitty and iTerm2 sequences are escape sequences tmux drops unless passed through; tmux draws sixel itself.
    if (tmux && !pass.ok && explicit !== "sixel")
      return fallback(`${explicit} needs tmux passthrough (${pass.reason})`);
    const r = await probe(stdin, stdout, CELL_QUERY + DA1_QUERY, null, false, timeoutMs);
    let detail = `${explicit}${explicit === "sixel" ? "" : via}: set by ui.images.protocol`;
    // tmux built with sixel accepts it from any program, then draws a "SIXEL IMAGE" text box on a terminal without it.
    if (tmux && explicit === "sixel" && !hints?.features.includes("sixel"))
      detail += "; tmux has sixel but the terminal doesn't (client_termfeatures)";
    else if (tmux && explicit !== "kitty") detail += "; may be misplaced in tmux";
    return caps(explicit, detail, r.cell);
  }

  // In tmux, DA1 is answered by tmux itself, at once, while the graphics query travels to the outer terminal and back:
  // the DA1 reply often arrives first. The DSR query passed through after it is answered by the outer terminal, in
  // order, after any graphics reply; tmux forwards both. So in tmux the probe waits for that DSR reply too (or the
  // timeout, with a tmux that doesn't forward it), and no graphics reply can arrive after the probe has stopped.
  const sendGraphics = !tmux || pass.ok;
  const kittyId = sendGraphics ? 1 + Math.floor(Math.random() * 0xfffffe) : null;
  let query = "";
  if (kittyId !== null) {
    // A 1×1 RGB pixel checked but not stored (`a=q`): the terminal answers OK or an error.
    const graphics = `\x1b_Gi=${kittyId},s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\`;
    query = tmux ? wrapTmux(graphics) + wrapTmux(CELL_QUERY) + wrapTmux(DSR_QUERY) : graphics;
  }
  query += CELL_QUERY + DA1_QUERY;
  const r = await probe(stdin, stdout, query, kittyId, tmux && kittyId !== null, timeoutMs);

  const term = identifyTerminal(env, hints);
  const name = term ? TERMINAL_NAMES[term] : null;
  if (r.kitty && term && PLACEHOLDERS[term])
    return caps("kitty", tmux ? `kitty${via}` : `kitty graphics (${name})`, r.cell);
  const iterm = term !== null && ITERM_INLINE[term] === true;
  if (tmux) {
    if (iterm || hints?.features.includes("sixel"))
      return fallback("sixel/iTerm2 images don't survive tmux redraws");
  } else {
    if (iterm) return caps("iterm", `iterm: ${name} inline images`, r.cell);
    if (r.sixel) return caps("sixel", "sixel", r.cell);
  }
  if (r.kitty)
    return fallback(`${name ?? "terminal"} has kitty graphics without known placeholder support`);
  if (!pass.ok) return fallback(pass.reason);
  return fallback(r.answered ? "terminal has no image protocol" : "no reply from the terminal");
}
