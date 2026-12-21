import { defineCommand } from "citty";
import { defaultConfig, loadConfig } from "../../core/config/load.ts";
import { keyringStore } from "../../core/secrets.ts";
import { systemToolEnv } from "../../tools/binaries.ts";
import { runDoctor } from "../../tools/doctor.ts";
import { detectDistro, readOsRelease } from "../../tools/install-hints.ts";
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

export default (ctx: CliContext) =>
  defineCommand({
    meta: { name: "doctor", description: "Check dependencies, config, database and permissions" },
    async run() {
      const report = await runDoctor({
        paths: ctx.paths,
        toolEnv: systemToolEnv(ctx.paths.binDir),
        distro: detectDistro(await readOsRelease()),
        keyring: keyringStore(),
        selfPath: process.execPath,
        uid: process.getuid?.() ?? 0,
      });
      const failed = report.checks.filter((c) => c.status === "error");
      process.exitCode =
        failed.length === 0
          ? Exit.ok
          : failed.some((c) => DEPENDENCY_CHECKS[c.id])
            ? Exit.dependencyMissing
            : Exit.error;

      if (ctx.out.json) {
        ctx.out.data({ ok: report.ok, checks: report.checks });
        return;
      }
      const icons = await loadConfig(ctx.paths.configFile).then(
        (l) => l.config.ui.icons,
        () => defaultConfig.ui.icons,
      );
      const glyphs = STATUS_GLYPHS[icons];
      const width = Math.max(...report.checks.map((c) => c.title.length));
      for (const c of report.checks) {
        const glyph = ctx.out.style(STYLE[c.status], glyphs[c.status].padEnd(2));
        ctx.out.print(`${glyph} ${ctx.out.style("bold", c.title.padEnd(width))}  ${c.summary}`);
        if (c.fix)
          ctx.out.print(`${" ".repeat(3 + width)}  ${ctx.out.style("dim", `fix: ${c.fix}`)}`);
      }
      const warns = report.checks.filter((c) => c.status === "warn").length;
      ctx.out.info(
        failed.length === 0
          ? `\n${warns === 0 ? "All good." : `${warns} warning(s).`}`
          : `\n${failed.length} problem(s), ${warns} warning(s).`,
      );
    },
  });
