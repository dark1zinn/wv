import { defineCommand } from "citty";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ConfigError, getConfigKey, loadConfig } from "../../core/config/load.ts";
import type { CliContext } from "../context.ts";
import { CliError, Exit } from "../exit.ts";

const NEW_CONFIG = `# wv configuration. Every key is optional; see \`wv config get <key>\` for current values.
# wv never rewrites this file.
`;

async function validate(ctx: CliContext): Promise<boolean> {
  try {
    const loaded = await loadConfig(ctx.paths.configFile);
    if (ctx.out.json) {
      ctx.out.data({
        valid: true,
        file: loaded.file,
        exists: loaded.exists,
        warnings: loaded.warnings,
      });
    } else {
      for (const w of loaded.warnings)
        ctx.out.error(`${ctx.out.style("yellow", "warning")} ${w.key}: ${w.message}`);
      ctx.out.info(loaded.exists ? `${loaded.file} is valid` : `no ${loaded.file}; using defaults`);
    }
    return true;
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    if (ctx.out.json) ctx.out.data({ valid: false, file: e.file, issues: e.issues });
    else
      for (const i of e.issues)
        ctx.out.error(`${ctx.out.style("red", "error")} ${i.key || "syntax"}: ${i.message}`);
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
        meta: { description: "Validate config.toml (exit 1 when invalid)" },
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
