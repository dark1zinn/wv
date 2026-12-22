import { styleText } from "node:util";
import { CliError, Exit } from "./exit.ts";

/** Global flags (PLAN §16), accepted anywhere before `--`. */
export type ColorMode = "auto" | "always" | "never";

export interface Globals {
  json: boolean;
  color: ColorMode;
  quiet: boolean;
  verbose: boolean;
  noDaemon: boolean;
  socket?: string;
}

const COLOR_MODES: readonly string[] = ["auto", "always", "never"];

export interface GlobalFlag {
  /** Long name without the dashes. */
  name: string;
  short?: string;
  /** Placeholder of the value the flag takes; absent for switches. */
  value?: string;
  /** The only values it accepts. */
  values?: readonly string[];
  description: string;
}

/** What `parseGlobals` accepts, for `--help` and shell completions. */
export const GLOBAL_FLAGS: readonly GlobalFlag[] = [
  { name: "json", description: 'Machine-readable output ({"v":1,…})' },
  { name: "color", value: "when", values: COLOR_MODES, description: "Color output" },
  { name: "no-color", description: "Same as --color never" },
  { name: "quiet", short: "q", description: "Less output" },
  { name: "verbose", short: "v", description: "More output" },
  { name: "no-daemon", description: "Fail instead of auto-starting the daemon" },
  { name: "socket", value: "path", description: "Daemon socket path" },
];

function colorMode(v: string | undefined): ColorMode {
  if (v === "auto" || v === "always" || v === "never") return v;
  throw new CliError(
    `--color expects ${COLOR_MODES.join("|")}, got ${JSON.stringify(v ?? "")}`,
    Exit.usage,
  );
}

/** Strip global flags out of argv, leaving the command's own arguments in order. */
export function parseGlobals(argv: string[]): { globals: Globals; rest: string[] } {
  const g: Globals = { json: false, color: "auto", quiet: false, verbose: false, noDaemon: false };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--json") g.json = true;
    else if (a === "-q" || a === "--quiet") g.quiet = true;
    else if (a === "-v" || a === "--verbose") g.verbose = true;
    else if (a === "--no-daemon") g.noDaemon = true;
    else if (a === "--no-color") g.color = "never";
    else if (a.startsWith("--color=")) g.color = colorMode(a.slice("--color=".length));
    else if (a === "--color") g.color = colorMode(argv[++i]);
    else if (a.startsWith("--socket=")) g.socket = a.slice("--socket=".length);
    else if (a === "--socket") {
      const v = argv[++i];
      if (!v) throw new CliError("--socket expects a path", Exit.usage);
      g.socket = v;
    } else rest.push(a);
  }
  return { globals: g, rest };
}

/** `--color` + NO_COLOR / FORCE_COLOR (https://no-color.org, https://force-color.org) + TTY detection. */
export function shouldColor(
  mode: ColorMode,
  isTTY: boolean,
  env: Record<string, string | undefined>,
): boolean {
  if (mode !== "auto") return mode === "always";
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false")
    return true;
  return isTTY && env.TERM !== "dumb";
}

export type Style = Parameters<typeof styleText>[0];

export interface Out {
  readonly json: boolean;
  readonly color: boolean;
  style(format: Style, text: string): string;
  /** Primary output (stdout). */
  print(text: string): void;
  /** Secondary chatter (stderr), silenced by --quiet. */
  info(text: string): void;
  /** Errors and warnings (stderr), never silenced. */
  error(text: string): void;
  /** Versioned JSON document on stdout (`{"v":1,…}`). */
  data(doc: Record<string, unknown>): void;
}

export interface OutStreams {
  stdout: { write(s: string): unknown; isTTY?: boolean };
  stderr: { write(s: string): unknown; isTTY?: boolean };
  env: Record<string, string | undefined>;
}

export function createOut(
  g: Globals,
  s: OutStreams = { stdout: process.stdout, stderr: process.stderr, env: process.env },
): Out {
  const color = shouldColor(g.color, !!s.stdout.isTTY, s.env);
  return {
    json: g.json,
    color,
    style: (format, text) => (color ? styleText(format, text, { validateStream: false }) : text),
    print: (text) => void s.stdout.write(`${text}\n`),
    info: (text) => void (g.quiet ? undefined : s.stderr.write(`${text}\n`)),
    error: (text) => void s.stderr.write(`${text}\n`),
    data: (doc) => void s.stdout.write(`${JSON.stringify({ v: 1, ...doc })}\n`),
  };
}
