import { type ArgsDef, type CommandDef, defineCommand, renderUsage, runCommand } from "citty";
import { ConfigError, defaultConfig, loadConfig } from "../core/config/load.ts";
import type { Config } from "../core/config/schema.ts";
import { resolvePaths } from "../core/paths.ts";
import { VERSION } from "../core/version.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit } from "./exit.ts";
import { createOut, GLOBAL_FLAGS, type Out, parseGlobals } from "./output.ts";
import { firstPositional, helpSubCommands } from "./subcommands.ts";

type AnyCommand = CommandDef<ArgsDef>;

/** Root command. Subcommands load lazily so `wv next` doesn't pay for `wv doctor`'s imports. */
export function rootCommand(ctx: CliContext): AnyCommand {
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
      completions: () => import("./commands/completions.ts").then((m) => m.completions(ctx)),
    },
  });
}

/** `--socket <path>` and what it does, aligned; every global flag in the order parseGlobals knows them. */
function globalHelp(): string {
  const rows = GLOBAL_FLAGS.map((g) => {
    const value = g.values ? ` ${g.values.join("|")}` : g.value ? ` <${g.value}>` : "";
    return [`${g.short ? `-${g.short}, ` : ""}--${g.name}${value}`, g.description] as const;
  });
  const w = Math.max(...rows.map(([flag]) => flag.length));
  return `

Without a command, wv opens the full-screen interface.
  ${"--plain".padEnd(w)}  Line-by-line interface for screen readers and simple terminals

Global flags:
${rows.map(([flag, what]) => `  ${flag.padEnd(w)}  ${what}`).join("\n")}`;
}

async function resolveValue<T>(v: T | Promise<T> | (() => T | Promise<T>)): Promise<T> {
  return typeof v === "function" ? (v as () => T | Promise<T>)() : v;
}

/**
 * The deepest command `args` names, through citty's and hand-dispatched subcommands, and what to type for it
 * (`["wv", "config", "get"]`): what `--help` and the hint of a usage error refer to.
 */
async function helpTarget(root: AnyCommand, args: string[]): Promise<[AnyCommand, string[]]> {
  let cmd = root;
  let rest = args;
  const path = ["wv"];
  for (;;) {
    const i = firstPositional(rest, (await resolveValue(cmd.args)) ?? {});
    if (i < 0) break;
    const name = rest[i]!;
    const subs = cmd.subCommands ? await resolveValue(cmd.subCommands) : helpSubCommands(cmd);
    const next = subs?.[name];
    if (!next) break;
    cmd = await resolveValue(next);
    path.push(name);
    rest = rest.slice(i + 1);
  }
  return [cmd, path];
}

/** citty's help page for `cmd`, named by its full path: citty knows one parent and only names given in `meta`. */
async function usagePage(cmd: AnyCommand, path: string[]): Promise<string> {
  const meta = { ...(await resolveValue(cmd.meta)), name: path.join(" ") };
  return renderUsage({ ...cmd, meta });
}

/** Run a mode that owns the terminal; failures become one line and an exit code. */
async function interactive(
  out: Out,
  globals: CliContext["globals"],
  run: () => Promise<number>,
): Promise<number> {
  try {
    return await run();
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
  // A terminal that can't move its cursor can't show the TUI either.
  const plain =
    (rest.length === 1 && rest[0] === "--plain") ||
    (rest.length === 0 && !out.json && process.stdout.isTTY && env.TERM === "dumb");
  if (plain)
    return interactive(out, globals, async () => (await import("./plain.ts")).runPlain(ctx));
  if (rest.length === 1 && rest[0] === "--bench")
    return interactive(out, globals, async () => {
      const { runTuiBench } = await import("../tui/index.ts");
      await runTuiBench();
      return Exit.ok;
    });
  // Bare `wv` on a terminal opens the TUI (PLAN §17); piped or with --json it prints the help below.
  if (rest.length === 0 && !out.json && process.stdout.isTTY && process.stdin.isTTY)
    return interactive(out, globals, async () => {
      // Lazy: CLI commands never load OpenTUI, Solid or the JSX transform.
      const [{ runTui }, { openDaemon }] = await Promise.all([
        import("../tui/index.ts"),
        import("./daemon-client.ts"),
      ]);
      return runTui({
        config: await ctx.config(),
        paths,
        env,
        connect: () => openDaemon(ctx, "tui"),
      });
    });
  if (rest.length === 0 || rest.includes("--help") || rest.includes("-h")) {
    const [cmd, path] = await helpTarget(root, rest);
    let extra = "";
    if (cmd === root) extra = globalHelp();
    else if (rest[0] === "completions")
      extra = (await import("./commands/completions.ts")).COMPLETIONS_HELP;
    out.print((await usagePage(cmd, path)) + extra);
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
      const [, path] = await helpTarget(root, rest);
      out.error(`wv: ${e.message}\nRun '${path.join(" ")} --help' for usage.`);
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
