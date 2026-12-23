import { defineCommand } from "citty";
import { expandHome } from "../../core/paths.ts";
import { formatClock } from "../../core/time.ts";
import type { HitKind } from "../../ipc/schema.ts";
import { positional } from "../args.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { hitDetail, parseSource } from "../resolve.ts";

const KINDS: Record<string, HitKind> = { track: "track", album: "album", artist: "artist" };

export const search = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "search", description: "Search the library and YouTube Music" },
    args: {
      query: positional({ many: true, required: true }),
      type: { type: "string", description: "comma-separated: track,album,artist" },
      source: { type: "string", description: "only search here: local or ytmusic" },
      limit: { type: "string", description: "max results (default 20)" },
    },
    run: ({ args }) => {
      const types = args.type?.split(",").map((t) => {
        const k = KINDS[t.trim()];
        if (!k)
          throw new CliError(`unknown --type ${t}; expected track, album or artist`, Exit.usage);
        return k;
      });
      const limit = args.limit === undefined ? 20 : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        throw new CliError("--limit must be 1–100", Exit.usage);
      const source = parseSource(args.source);
      return withDaemon(ctx, async (c) => {
        const { hits } = await c.call("library.search", {
          q: args._.join(" "),
          limit,
          ...(types ? { types } : {}),
          ...(source ? { providers: [source] } : {}),
        });
        if (ctx.out.json) return ctx.out.data({ hits });
        if (hits.length === 0) return ctx.out.info("no matches");
        for (const h of hits) {
          const kind = ctx.out.style("dim", h.kind.padEnd(6));
          const dur = h.track ? `  ${ctx.out.style("dim", formatClock(h.track.durationMs))}` : "";
          ctx.out.print(
            `${kind} ${h.kind === "track" && h.track ? h.track.title : h.label}  ${ctx.out.style("dim", hitDetail(h))}${dur}`,
          );
        }
      });
    },
  });

function bytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export const library = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "library",
      description: "Scan the local library, show its stats or liked tracks",
    },
    subCommands: {
      liked: () => import("./playlists.ts").then((m) => m.liked(ctx)),
      scan: defineCommand({
        meta: { name: "scan", description: "Scan library.root for new, changed and removed files" },
        args: {
          full: { type: "boolean", description: "re-read every file, not just changed ones" },
        },
        run: ({ args }) =>
          withDaemon(ctx, async (c) => {
            const r = await c.call("library.scan", { full: !!args.full });
            if (ctx.out.json) return ctx.out.data({ ...r });
            ctx.out.print(
              `${r.added} added, ${r.updated} updated, ${r.removed} removed, ${r.unchanged} unchanged (${(r.durationMs / 1000).toFixed(1)} s)`,
            );
            for (const e of r.errors)
              ctx.out.error(`${ctx.out.style("yellow", "skipped")} ${e.path}: ${e.message}`);
          }),
      }),
      stats: defineCommand({
        meta: { name: "stats", description: "Library totals" },
        run: () =>
          withDaemon(ctx, async (c) => {
            const s = await c.call("library.stats", {});
            if (ctx.out.json) return ctx.out.data({ ...s });
            ctx.out.print(`${s.root}${s.scanning ? " (scanning…)" : ""}`);
            ctx.out.print(`${s.tracks} tracks · ${s.albums} albums · ${s.artists} artists`);
            ctx.out.print(
              `${s.files} files · ${bytes(s.totalBytes)} · ${formatClock(s.totalDurationMs)}`,
            );
          }),
      }),
      path: defineCommand({
        meta: { name: "path", description: "Print library.root" },
        async run() {
          const root = expandHome((await ctx.config()).library.root, ctx.paths.home);
          if (ctx.out.json) ctx.out.data({ root });
          else ctx.out.print(root);
        },
      }),
    },
  });
