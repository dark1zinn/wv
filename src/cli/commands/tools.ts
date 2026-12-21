import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineCommand } from "citty";
import {
  type ManagedName,
  ManagedToolError,
  systemManagedDeps,
  updateTool,
} from "../../tools/managed.ts";
import type { CliContext } from "../context.ts";
import { Exit } from "../exit.ts";

type Outcome =
  | { name: ManagedName; status: "updated" | "up-to-date"; from: string | null; to: string }
  | { name: ManagedName; status: "system"; path: string }
  | { name: ManagedName; status: "missing" }
  | {
      name: ManagedName;
      status: "error";
      error: string;
      kind: ManagedToolError["kind"] | "unknown";
    };

const NAMES: readonly ManagedName[] = ["yt-dlp", "qjs"];

/** `wv update-tools` (PLAN §9.3): update the managed yt-dlp and quickjs-ng in `<data>/bin`. */
export default (ctx: CliContext) =>
  defineCommand({
    meta: { name: "update-tools", description: "Update the managed yt-dlp and quickjs-ng" },
    async run() {
      const deps = {
        ...systemManagedDeps(ctx.paths.binDir),
        channel: (await ctx.config()).ytdlp.channel,
      };
      const outcomes: Outcome[] = [];
      for (const name of NAMES) {
        if (!existsSync(join(deps.binDir, name))) {
          // Only yt-dlp has a meaningful system copy; a PATH qjs is never used.
          const system = name === "yt-dlp" ? Bun.which(name) : null;
          outcomes.push(
            system ? { name, status: "system", path: system } : { name, status: "missing" },
          );
          continue;
        }
        try {
          const r = await updateTool(name, deps);
          outcomes.push({
            name,
            status: r.changed ? "updated" : "up-to-date",
            from: r.from,
            to: r.to,
          });
        } catch (e) {
          const kind = e instanceof ManagedToolError ? e.kind : "unknown";
          outcomes.push({ name, status: "error", error: (e as Error).message, kind });
        }
      }

      const errors = outcomes.filter((o) => o.status === "error");
      process.exitCode =
        errors.length === 0
          ? Exit.ok
          : errors.some((o) => o.kind === "network")
            ? Exit.provider
            : Exit.error;

      if (ctx.out.json) {
        ctx.out.data({ tools: outcomes });
        return;
      }
      for (const o of outcomes) {
        switch (o.status) {
          case "updated":
            ctx.out.print(`${o.name}: ${o.from ?? "none"} → ${o.to}`);
            break;
          case "up-to-date":
            ctx.out.print(`${o.name}: up to date (${o.to})`);
            break;
          case "system":
            ctx.out.print(`${o.name}: ${o.path} is managed by the system package manager`);
            break;
          case "missing":
            ctx.out.print(`${o.name}: not installed (wv doctor --fix installs it when needed)`);
            break;
          case "error":
            ctx.out.error(`${o.name}: ${o.error}`);
            break;
        }
      }
    },
  });
