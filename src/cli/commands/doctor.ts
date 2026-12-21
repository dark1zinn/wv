import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineCommand } from "citty";
import { keyringStore } from "../../core/secrets.ts";
import { systemToolEnv } from "../../tools/binaries.ts";
import { type DoctorDeps, type DoctorReport, runDoctor } from "../../tools/doctor.ts";
import { detectDistro, readOsRelease } from "../../tools/install-hints.ts";
import { systemTmuxRunner } from "../../tui/images/tmux.ts";
import {
  installTool,
  type ManagedName,
  ManagedToolError,
  systemManagedDeps,
  updateTool,
} from "../../tools/managed.ts";
import type { CliContext } from "../context.ts";
import { Exit } from "../exit.ts";
import { STATUS_GLYPHS } from "../glyphs.ts";
import type { Style } from "../output.ts";

/** Checks whose failure means an external dependency is missing (exit 7). */
const DEPENDENCY_CHECKS: Record<string, true> = {
  mpv: true,
  ffmpeg: true,
  ffprobe: true,
  "yt-dlp": true,
  "js-runtime": true,
  librespot: true,
};

const STYLE: Record<"ok" | "info" | "warn" | "error", Style> = {
  ok: "green",
  info: "blue",
  warn: "yellow",
  error: "red",
};

type Fixed =
  | { name: ManagedName; action: "installed" | "updated"; version: string; path: string }
  | { name: ManagedName; error: string; kind: ManagedToolError["kind"] | "unknown" };

/** Install (or update) the managed tools the report's checks point at. */
async function applyFixes(ctx: CliContext, report: DoctorReport): Promise<Fixed[]> {
  const deps = systemManagedDeps(ctx.paths.binDir);
  const fixed: Fixed[] = [];
  const seen: Partial<Record<ManagedName, true>> = {};
  for (const c of report.checks) {
    const name = c.fixWith;
    if (!name || seen[name]) continue;
    seen[name] = true;
    const path = join(deps.binDir, name);
    try {
      // A managed yt-dlp that runs but is too old updates itself; anything else gets a fresh install.
      if (name === "yt-dlp" && c.status === "warn" && existsSync(path)) {
        const r = await updateTool(name, { ...deps, channel: (await ctx.config()).ytdlp.channel });
        fixed.push({ name, action: "updated", version: r.to, path });
      } else {
        const e = await installTool(name, deps);
        fixed.push({ name, action: "installed", version: e.version, path: e.path });
      }
    } catch (e) {
      const kind = e instanceof ManagedToolError ? e.kind : "unknown";
      fixed.push({ name, error: (e as Error).message, kind });
    }
  }
  return fixed;
}

export default (ctx: CliContext) =>
  defineCommand({
    meta: { name: "doctor", description: "Check dependencies, config, database and permissions" },
    args: {
      fix: {
        type: "boolean",
        description: "Install the managed yt-dlp / quickjs-ng where the checks call for them",
      },
    },
    async run({ args }) {
      const deps: DoctorDeps = {
        paths: ctx.paths,
        toolEnv: systemToolEnv(ctx.paths.binDir),
        distro: detectDistro(await readOsRelease()),
        keyring: keyringStore(),
        selfPath: process.execPath,
        uid: process.getuid?.() ?? 0,
        terminal: {
          env: process.env,
          stdin: process.stdin,
          stdout: process.stdout,
          run: systemTmuxRunner(process.env),
        },
      };
      let report = await runDoctor(deps);
      const glyphs = STATUS_GLYPHS[(await ctx.config()).ui.icons];

      const render = (r: DoctorReport) => {
        const width = Math.max(...r.checks.map((c) => c.title.length));
        for (const c of r.checks) {
          const glyph = ctx.out.style(STYLE[c.status], glyphs[c.status].padEnd(2));
          ctx.out.print(`${glyph} ${ctx.out.style("bold", c.title.padEnd(width))}  ${c.summary}`);
          if (c.fix)
            ctx.out.print(`${" ".repeat(3 + width)}  ${ctx.out.style("dim", `fix: ${c.fix}`)}`);
        }
        const failed = r.checks.filter((c) => c.status === "error").length;
        const warns = r.checks.filter((c) => c.status === "warn").length;
        ctx.out.info(
          failed === 0
            ? `\n${warns === 0 ? "All good." : `${warns} warning(s).`}`
            : `\n${failed} problem(s), ${warns} warning(s).`,
        );
      };

      let fixed: Fixed[] | undefined;
      if (args.fix) {
        if (!ctx.out.json) render(report);
        fixed = await applyFixes(ctx, report);
        if (!ctx.out.json) {
          ctx.out.print("");
          if (fixed.length === 0) ctx.out.print("Nothing --fix can do.");
          for (const f of fixed) {
            ctx.out.print(
              "error" in f
                ? ctx.out.style("red", `${f.name}: ${f.error}`)
                : `${f.name}: ${f.action} ${f.version} (${f.path})`,
            );
          }
        }
        if (fixed.length > 0) {
          report = await runDoctor(deps);
          if (!ctx.out.json) ctx.out.print("");
        }
      }

      const failed = report.checks.filter((c) => c.status === "error");
      process.exitCode = fixed?.some((f) => "error" in f && f.kind === "network")
        ? Exit.provider
        : failed.length === 0
          ? Exit.ok
          : failed.some((c) => DEPENDENCY_CHECKS[c.id])
            ? Exit.dependencyMissing
            : Exit.error;

      if (ctx.out.json) {
        ctx.out.data({ ok: report.ok, ...(fixed ? { fixed } : {}), checks: report.checks });
        return;
      }
      if (!args.fix || (fixed && fixed.length > 0)) render(report);
    },
  });
