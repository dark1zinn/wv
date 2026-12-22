import { type ArgsDef, type CommandDef, defineCommand, renderUsage, runCommand } from "citty";
import { ConfigError, defaultConfig, loadConfig } from "../core/config/load.ts";
import type { Config } from "../core/config/schema.ts";
import { resolvePaths } from "../core/paths.ts";
import { VERSION } from "../core/version.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit } from "./exit.ts";
import { createOut, parseGlobals } from "./output.ts";
import { helpSubCommands } from "./subcommands.ts";

type AnyCommand = CommandDef<ArgsDef>;

/** Root command. Subcommands load lazily so `wv next` doesn't pay for `wv doctor`'s imports. */
function rootCommand(ctx: CliContext): AnyCommand {
  return defineCommand({
    meta: { name: "wv", version: VERSION, description: "wv (wave): terminal music player" },
    subCommands: {
      play: () => import("./commands/playback.ts").then((m) => m.play(ctx)),
      pause: () => import("./commands/playback.ts").then((m) => m.simple(ctx, "pause")),
      resume: () => import("./commands/playback.ts").then((m) => m.simple(ctx, "resume")),
      toggle: () => import("./commands/playback.ts").then((m) => m.simple(ctx, "toggle")),
      stop: () => import("./commands/playback.ts").then((m) => m.simple(ctx, "stop")),
      next: () => import("./commands/playback.ts").then((m) => m.simple(ctx, "next")),
      prev: () => import("./commands/playback.ts").then((m) => m.simple(ctx, "prev")),
      seek: () => import("./commands/playback.ts").then((m) => m.seek(ctx)),
      volume: () => import("./commands/playback.ts").then((m) => m.volume(ctx)),
      mute: () => import("./commands/playback.ts").then((m) => m.mute(ctx)),
      shuffle: () => import("./commands/playback.ts").then((m) => m.shuffle(ctx)),
      repeat: () => import("./commands/playback.ts").then((m) => m.repeat(ctx)),
      status: () => import("./commands/playback.ts").then((m) => m.status(ctx)),
      queue: () => import("./commands/queue.ts").then((m) => m.default(ctx)),
      search: () => import("./commands/library.ts").then((m) => m.search(ctx)),
      library: () => import("./commands/library.ts").then((m) => m.library(ctx)),
      playlist: () => import("./commands/playlists.ts").then((m) => m.playlist(ctx)),
      sync: () => import("./commands/playlists.ts").then((m) => m.sync(ctx)),
      like: () => import("./commands/tracks.ts").then((m) => m.like(ctx, true)),
      unlike: () => import("./commands/tracks.ts").then((m) => m.like(ctx, false)),
      download: () => import("./commands/downloads.ts").then((m) => m.download(ctx)),
      downloads: () => import("./commands/downloads.ts").then((m) => m.downloads(ctx)),
      link: () => import("./commands/tracks.ts").then((m) => m.link(ctx)),
      unlink: () => import("./commands/tracks.ts").then((m) => m.unlink(ctx)),
      devices: () => import("./commands/devices.ts").then((m) => m.devices(ctx)),
      login: () => import("./commands/accounts.ts").then((m) => m.login(ctx)),
      logout: () => import("./commands/accounts.ts").then((m) => m.logout(ctx)),
      accounts: () => import("./commands/accounts.ts").then((m) => m.accounts(ctx)),
      discord: () => import("./commands/discord.ts").then((m) => m.discord(ctx)),
      events: () => import("./commands/events.ts").then((m) => m.events(ctx)),
      lyrics: () => import("./commands/lyrics.ts").then((m) => m.lyrics(ctx)),
      daemon: () => import("./commands/daemon.ts").then((m) => m.default(ctx)),
      doctor: () => import("./commands/doctor.ts").then((m) => m.default(ctx)),
      "update-tools": () => import("./commands/tools.ts").then((m) => m.default(ctx)),
      "update-manifests": () => import("./commands/manifests.ts").then((m) => m.default(ctx)),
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

/** Walk positional args through subcommands (citty's and hand-dispatched ones) to find what `--help` refers to. */
async function helpTarget(
  root: AnyCommand,
  args: string[],
): Promise<[AnyCommand, AnyCommand | undefined]> {
  let cmd = root;
  let parent: AnyCommand | undefined;
  for (const a of args) {
    if (a.startsWith("-")) continue;
    const subs = cmd.subCommands ? await resolveValue(cmd.subCommands) : helpSubCommands(cmd);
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
  const paths = resolvePaths({ env });
  let config: Promise<Config> | undefined;
  const ctx: CliContext = {
    globals,
    out,
    paths,
    env,
    config: () =>
      (config ??= loadConfig(paths.configFile).then(
        (l) => l.config,
        () => defaultConfig,
      )),
  };
  const root = rootCommand(ctx);

  // `wv daemon [--foreground]` runs the daemon itself; `wv daemon <sub>` goes through the CLI below.
  if (rest[0] === "daemon" && rest.slice(1).every((a) => a === "--foreground")) {
    // Lazy: CLI commands never load the daemon's modules.
    const { runDaemon } = await import("../daemon/main.ts");
    const code = await runDaemon({ paths, foreground: rest.includes("--foreground") });
    // Watchers, workers or a wedged engine could keep the event loop alive; the daemon is done either way.
    process.exit(code);
  }

  if (rest[0] === "--version" || rest[0] === "-V") {
    if (out.json) out.data({ version: VERSION });
    else out.print(VERSION);
    return Exit.ok;
  }
  // Bare `wv` on a terminal opens the TUI (PLAN §17); piped or with --json it prints the help below.
  if (rest.length === 0 && !out.json && process.stdout.isTTY && process.stdin.isTTY) {
    try {
      // Lazy: CLI commands never load OpenTUI, Solid or the JSX transform.
      const [{ runTui }, { openDaemon }] = await Promise.all([
        import("../tui/index.ts"),
        import("./daemon-client.ts"),
      ]);
      return await runTui({
        config: await ctx.config(),
        paths,
        env,
        connect: () => openDaemon(ctx, "tui"),
      });
    } catch (e) {
      if (e instanceof CliError) {
        out.error(`wv: ${e.message}`);
        return e.exit;
      }
      const err = e instanceof Error ? e : new Error(String(e));
      out.error(`wv: ${globals.verbose ? (err.stack ?? err.message) : err.message}`);
      return Exit.error;
    }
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
      // Errors never go to stdout, so `--json` consumers only ever parse successful documents there.
      if (out.json)
        out.error(JSON.stringify({ v: 1, error: { message: e.message, code: e.exit, ...e.data } }));
      else out.error(`wv: ${e.message}`);
      return e.exit;
    }
    // citty usage errors (unknown command, missing positional).
    if (e instanceof Error && e.name === "CLIError") {
      out.error(`wv: ${e.message}\nRun 'wv --help' for usage.`);
      return Exit.usage;
    }
    if (e instanceof ConfigError) {
      if (out.json) {
        const error = {
          message: "invalid config",
          code: Exit.error,
          file: e.file,
          issues: e.issues,
        };
        out.error(JSON.stringify({ v: 1, error }));
      } else {
        out.error(`wv: ${e.message}\n  fix: wv config edit`);
      }
      return Exit.error;
    }
    // Unexpected failures: a one-line message unless -v asks for the stack.
    const err = e instanceof Error ? e : new Error(String(e));
    out.error(
      `wv: ${globals.verbose ? (err.stack ?? err.message) : `${err.message} (run with -v for details)`}`,
    );
    return Exit.error;
  }
}
