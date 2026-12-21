/**
 * tmux helpers for terminal graphics (PLAN §18.1–18.2). Commands go through an injectable runner so detection and
 * `wv doctor` can be tested without a tmux server.
 */

export interface TmuxResult {
  code: number;
  stdout: string;
}

/** Runs `tmux <args>` against the server and pane of the environment it was made for. */
export type TmuxRunner = (args: readonly string[]) => Promise<TmuxResult>;

/** What `allow-passthrough` is set to for the current pane; null when tmux can't tell (not running, older than 3.3). */
export type Passthrough = "on" | "all" | "off";

/** Commands answer in milliseconds; a wedged server must not stall the TUI start. */
const TMUX_TIMEOUT_MS = 1000;

/**
 * The real runner. tmux finds the server through `TMUX` and the pane through `TMUX_PANE`, so it gets the same
 * environment the detection looks at. A missing tmux binary reads as a failed command.
 */
export function systemTmuxRunner(env: Record<string, string | undefined>): TmuxRunner {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) vars[k] = v;
  return async (args) => {
    try {
      const proc = Bun.spawn(["tmux", ...args], {
        env: vars,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        timeout: TMUX_TIMEOUT_MS,
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return { code, stdout };
    } catch {
      return { code: 127, stdout: "" };
    }
  };
}

/**
 * Wrap one escape sequence in a DCS passthrough so tmux forwards it to the outer terminal. tmux limits the size of a
 * single DCS, so callers wrap each graphics chunk separately.
 */
export const wrapTmux = (seq: string): string =>
  "\x1bPtmux;" + seq.replaceAll("\x1b", "\x1b\x1b") + "\x1b\\";

function asPassthrough(out: string): Passthrough | null {
  const v = out.trim();
  return v === "on" || v === "all" || v === "off" ? v : null;
}

/** Effective `allow-passthrough` for the current pane: `-A` resolves pane → window → global inheritance. */
export async function tmuxPassthrough(run: TmuxRunner): Promise<Passthrough | null> {
  const pane = await run(["show", "-Apv", "allow-passthrough"]);
  if (pane.code === 0) {
    const v = asPassthrough(pane.stdout);
    if (v) return v;
  }
  const global = await run(["show", "-gv", "allow-passthrough"]);
  return global.code === 0 ? asPassthrough(global.stdout) : null;
}

/** Turn passthrough on for this pane only (as kitty's own tools do), leaving the user's global setting alone. */
export async function enableTmuxPassthrough(run: TmuxRunner): Promise<boolean> {
  return (await run(["set", "-p", "allow-passthrough", "on"])).code === 0;
}

/** What tmux knows about the outer terminal: TERM_PROGRAM inside tmux is "tmux", so detection asks tmux instead. */
export interface TmuxHints {
  /** The attached client's TERM (`xterm-kitty`, `xterm-ghostty`, `foot`). */
  termname: string;
  /** The client's self-reported terminal (`kitty(0.39.1)`, `WezTerm 20240203`); empty before tmux 3.4. */
  termtype: string;
  /**
   * `client_termfeatures` (`RGB`, `sixel`, …), learned from terminfo and the outer terminal's DA1. tmux built with
   * sixel lists 4 in its own DA1 whatever the outer terminal is; only `sixel` here means the image reaches the screen.
   */
  features: string[];
  /** Session environment over the global one; `update-environment` copies the outer variables into the session. */
  env: Record<string, string>;
}

/** Parse `show-environment` output: `NAME=value` lines, `-NAME` for variables removed from the environment. */
function parseEnvironment(out: string, into: Record<string, string>): void {
  for (const line of out.split("\n")) {
    if (line.startsWith("-")) {
      delete into[line.slice(1)];
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) into[line.slice(0, eq)] = line.slice(eq + 1);
  }
}

export async function tmuxHints(run: TmuxRunner): Promise<TmuxHints> {
  const [client, global, session] = await Promise.all([
    run(["display", "-p", "#{client_termname}\t#{client_termtype}\t#{client_termfeatures}"]),
    run(["show-environment", "-g"]),
    run(["show-environment"]),
  ]);
  const [termname = "", termtype = "", features = ""] =
    client.code === 0 ? client.stdout.replace(/\n$/, "").split("\t") : [];
  const env: Record<string, string> = {};
  if (global.code === 0) parseEnvironment(global.stdout, env);
  if (session.code === 0) parseEnvironment(session.stdout, env);
  return { termname, termtype, features: features.split(",").filter(Boolean), env };
}

/** The `update-environment` list (one name per line); null when tmux can't be asked. */
export async function tmuxUpdateEnvironment(run: TmuxRunner): Promise<string[] | null> {
  const r = await run(["show", "-gv", "update-environment"]);
  if (r.code !== 0) return null;
  return r.stdout.split(/\s+/).filter(Boolean);
}
