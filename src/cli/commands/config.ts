import { defineCommand } from "citty";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ConfigError, getConfigKey, loadConfig } from "../../core/config/load.ts";
import { NEW_CONFIG, writeConfigValue } from "../../core/config/write.ts";
import { RpcError } from "../../ipc/errors.ts";
import type { ConfigSetView } from "../../ipc/protocol.ts";
import { type KeymapReport, validateKeymaps } from "../../tui/keymap/validate.ts";
import type { CliContext } from "../context.ts";
import { connectIfRunning, openDaemon, rpcToCliError } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";

const LISTENBRAINZ_TOKEN_KEY = "integrations.listenbrainz_token";

/**
 * `wv config set`: through the running daemon (it validates, writes and applies live keys), else straight into the
 * file with the same validation (src/core/config/write.ts) so it works without a daemon. The ListenBrainz token always
 * goes through the daemon, started if needed: it belongs in the keyring and never in the file.
 */
export async function setKey(ctx: CliContext, key: string, raw: string): Promise<ConfigSetView> {
  const client =
    key === LISTENBRAINZ_TOKEN_KEY ? await openDaemon(ctx, "cli") : await connectIfRunning(ctx);
  if (client) {
    try {
      return await client.call("config.set", { key, value: raw });
    } catch (e) {
      throw e instanceof RpcError ? rpcToCliError(e) : e;
    } finally {
      client.close();
    }
  }
  try {
    const { value } = await writeConfigValue(ctx.paths.configFile, key, raw);
    // No daemon runs: it reads the new value when it starts.
    return { key, value, restart: false };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    // Same exit code as the daemon's INVALID_PARAMS.
    throw new CliError(
      e.issues.map((i) => (i.key ? `${i.key}: ${i.message}` : i.message)).join("\n"),
      Exit.usage,
      { issues: e.issues },
    );
  }
}

/** Keymap override files (PLAN §17.4): problems per file, then "valid" for clean existing files. */
function reportKeymaps(ctx: CliContext, reports: KeymapReport[]): void {
  for (const r of reports) {
    for (const p of r.problems)
      ctx.out.error(
        `${ctx.out.style(p.severity === "error" ? "red" : "yellow", p.severity)} ${r.file}${p.key ? ` ${p.key}` : ""}: ${p.message}`,
      );
    if (r.exists && r.problems.length === 0) ctx.out.info(`${r.file} is valid`);
  }
}

async function validate(ctx: CliContext): Promise<boolean> {
  const keymaps = await validateKeymaps(ctx.paths);
  const keymapsValid = keymaps.every((k) => k.problems.every((p) => p.severity !== "error"));
  try {
    const loaded = await loadConfig(ctx.paths.configFile);
    if (ctx.out.json) {
      ctx.out.data({
        valid: keymapsValid,
        file: loaded.file,
        exists: loaded.exists,
        warnings: loaded.warnings,
        keymaps,
      });
    } else {
      for (const w of loaded.warnings)
        ctx.out.error(`${ctx.out.style("yellow", "warning")} ${w.key}: ${w.message}`);
      ctx.out.info(loaded.exists ? `${loaded.file} is valid` : `no ${loaded.file}; using defaults`);
      reportKeymaps(ctx, keymaps);
    }
    return keymapsValid;
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    if (ctx.out.json) ctx.out.data({ valid: false, file: e.file, issues: e.issues, keymaps });
    else {
      for (const i of e.issues)
        ctx.out.error(`${ctx.out.style("red", "error")} ${i.key || "syntax"}: ${i.message}`);
      reportKeymaps(ctx, keymaps);
    }
    return false;
  }
}

export default (ctx: CliContext) =>
  defineCommand({
    meta: { name: "config", description: "Show, validate or edit config.toml" },
    subCommands: {
      path: defineCommand({
        meta: { description: "Print the config file path" },
        run: () =>
          ctx.out.json
            ? ctx.out.data({ path: ctx.paths.configFile })
            : ctx.out.print(ctx.paths.configFile),
      }),
      validate: defineCommand({
        meta: { description: "Validate config.toml and keymap files (exit 1 when invalid)" },
        async run() {
          if (!(await validate(ctx))) process.exitCode = Exit.error;
        },
      }),
      get: defineCommand({
        meta: { description: "Print the effective value of a key, e.g. playback.volume_step" },
        args: { key: { type: "positional", required: true, description: "dotted key" } },
        async run({ args }) {
          const { config } = await loadConfig(ctx.paths.configFile);
          const value = getConfigKey(config, args.key);
          if (value === undefined)
            throw new CliError(`unknown config key: ${args.key}`, Exit.notFound);
          if (ctx.out.json) ctx.out.data({ key: args.key, value });
          else ctx.out.print(typeof value === "string" ? value : JSON.stringify(value, null, 2));
        },
      }),
      set: defineCommand({
        meta: {
          description:
            "Set a key in config.toml in place, e.g. `wv config set ui.keymap vim` (lists: a,b)",
        },
        args: {
          key: { type: "positional", required: true, description: "dotted key" },
          value: {
            type: "positional",
            required: true,
            description: "true/false, a number, a comma-separated list or text",
          },
        },
        async run({ args }) {
          const r = await setKey(ctx, args.key, args.value);
          if (ctx.out.json) return ctx.out.data({ ...r });
          if (r.key === LISTENBRAINZ_TOKEN_KEY) {
            // The daemon answers with the ListenBrainz user name (null: removed), never the token.
            if (typeof r.value === "string") ctx.out.print(`ListenBrainz: connected as ${r.value}`);
            else ctx.out.print("ListenBrainz token removed");
            return;
          }
          ctx.out.print(`set ${r.key} = ${JSON.stringify(r.value)}`);
          if (r.restart) ctx.out.info("(restart the daemon to apply: wv daemon restart)");
        },
      }),
      edit: defineCommand({
        meta: { description: "Open config.toml in $VISUAL / $EDITOR, then validate it" },
        async run() {
          const file = ctx.paths.configFile;
          if (!(await Bun.file(file).exists())) {
            await mkdir(dirname(file), { recursive: true });
            await Bun.write(file, NEW_CONFIG);
          }
          const editor = ctx.env.VISUAL || ctx.env.EDITOR || "vi";
          // $EDITOR may carry arguments ("code --wait"); let the shell split it.
          const proc = Bun.spawn(["sh", "-c", `${editor} "$1"`, "sh", file], {
            stdio: ["inherit", "inherit", "inherit"],
          });
          if ((await proc.exited) !== 0)
            throw new CliError(`${editor} exited with ${proc.exitCode}`);
          if (!(await validate(ctx))) process.exitCode = Exit.error;
        },
      }),
    },
  });
