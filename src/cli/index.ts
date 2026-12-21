import { type ArgsDef, type CommandDef, defineCommand, renderUsage, runCommand } from "citty";
import { resolvePaths } from "../core/paths.ts";
import { VERSION } from "../core/version.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit } from "./exit.ts";
import { createOut, parseGlobals } from "./output.ts";

type AnyCommand = CommandDef<ArgsDef>;

/** Root command. Subcommands load lazily so `wv next` doesn't pay for `wv doctor`'s imports. */
function rootCommand(ctx: CliContext): AnyCommand {
  return defineCommand({
    meta: { name: "wv", version: VERSION, description: "wv (wave): terminal music player" },
    subCommands: {
      doctor: () => import("./commands/doctor.ts").then((m) => m.default(ctx)),
      config: () => import("./commands/config.ts").then((m) => m.default(ctx)),
    },
  });
}

const GLOBAL_HELP = `

Global flags:
  --json                  Machine-readable output ({"v":1,…})
  --color auto|always|never
  -q, --quiet             Less output
  -v, --verbose           More output
  --no-daemon             Fail instead of auto-starting the daemon
  --socket <path>         Daemon socket path`;

async function resolveValue<T>(v: T | Promise<T> | (() => T | Promise<T>)): Promise<T> {
  return typeof v === "function" ? (v as () => T | Promise<T>)() : v;
}

/** Walk positional args through subcommands to find the command `--help` refers to. */
async function helpTarget(
  root: AnyCommand,
  args: string[],
): Promise<[AnyCommand, AnyCommand | undefined]> {
  let cmd = root;
  let parent: AnyCommand | undefined;
  for (const a of args) {
    if (a.startsWith("-")) continue;
    const subs = cmd.subCommands ? await resolveValue(cmd.subCommands) : undefined;
    const next = subs?.[a];
    if (!next) break;
    parent = cmd;
    cmd = await resolveValue(next);
  }
  return [cmd, parent];
}

/** Run the CLI and return the process exit code. */
export async function main(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  let globals: CliContext["globals"];
  let rest: string[];
  try {
    ({ globals, rest } = parseGlobals(argv));
  } catch (e) {
    process.stderr.write(`wv: ${(e as Error).message}\n`);
    return Exit.usage;
  }
  const out = createOut(globals);
  const ctx: CliContext = { globals, out, paths: resolvePaths({ env }), env };
  const root = rootCommand(ctx);

  if (rest[0] === "--version" || rest[0] === "-V") {
    if (out.json) out.data({ version: VERSION });
    else out.print(VERSION);
    return Exit.ok;
  }
  if (rest.length === 0 || rest.includes("--help") || rest.includes("-h")) {
    const [cmd, parent] = await helpTarget(root, rest);
    out.print((await renderUsage(cmd, parent)) + (cmd === root ? GLOBAL_HELP : ""));
    return Exit.ok;
  }

  try {
    await runCommand(root, { rawArgs: rest });
    return typeof process.exitCode === "number" ? process.exitCode : Exit.ok;
  } catch (e) {
    if (e instanceof CliError) {
      if (out.json) out.data({ error: { message: e.message, code: e.exit, ...e.data } });
      else out.error(`wv: ${e.message}`);
      return e.exit;
    }
    // citty usage errors (unknown command, missing positional).
    if (e instanceof Error && e.name === "CLIError") {
      out.error(`wv: ${e.message}\nRun 'wv --help' for usage.`);
      return Exit.usage;
    }
    out.error(`wv: ${(e as Error).stack ?? String(e)}`);
    return Exit.error;
  }
}
