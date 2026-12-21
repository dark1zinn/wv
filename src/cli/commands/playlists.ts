import { defineCommand } from "citty";
import { formatClock } from "../../core/time.ts";
import type { RpcClient } from "../../ipc/client.ts";
import type { PlaylistView, SyncResultView } from "../../ipc/protocol.ts";
import { type AccountServiceName, AccountServiceSchema, type Params } from "../../ipc/schema.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { trackLine } from "../format.ts";
import { pick } from "../picker.ts";
import { show } from "./playback.ts";

/** `wv playlist`, `wv sync`, `wv library liked` (PLAN §16): account playlists and likes pulled by the daemon. */

/** Source badges (PLAN §7.3). */
export const BADGE: Record<AccountServiceName, string> = { spotify: "S", ytmusic: "Y" };

export function parseService(value: string | undefined): AccountServiceName | undefined {
  if (value === undefined) return undefined;
  if (!AccountServiceSchema.options.includes(value as AccountServiceName))
    throw new CliError(`unknown --source ${value}; expected spotify or ytmusic`, Exit.usage);
  return value as AccountServiceName;
}

function countLabel(p: PlaylistView): string {
  const n = p.trackCount ?? p.itemCount;
  const unsynced = p.syncedAt === null ? ", not synced yet" : "";
  return `${n} track${n === 1 ? "" : "s"}${unsynced}`;
}

/** Find a playlist by name: exact (case-insensitive), then prefix, then substring; several → picker or exit 4. */
async function findPlaylist(
  ctx: CliContext,
  client: RpcClient,
  name: string,
  service: AccountServiceName | undefined,
): Promise<PlaylistView> {
  const { playlists } = await client.call("playlists.list", service ? { service } : {});
  const q = name.toLowerCase();
  const tiers = [
    playlists.filter((p) => p.name.toLowerCase() === q),
    playlists.filter((p) => p.name.toLowerCase().startsWith(q)),
    playlists.filter((p) => p.name.toLowerCase().includes(q)),
  ];
  const hits = tiers.find((t) => t.length > 0) ?? [];
  if (hits.length === 0) throw new CliError(`no playlist matches "${name}"`, Exit.notFound);
  if (hits.length === 1) return hits[0]!;
  const choices = hits.map((p) => ({
    label: p.name,
    detail: `${BADGE[p.service]} · ${countLabel(p)}${p.owner ? ` · ${p.owner}` : ""}`,
    value: p,
  }));
  if (process.stdin.isTTY && process.stderr.isTTY && !ctx.out.json) {
    const chosen = await pick(`Which playlist?`, choices);
    if (!chosen) throw new CliError("canceled", Exit.error);
    return chosen;
  }
  throw new CliError(`"${name}" matches ${hits.length} playlists`, Exit.ambiguous, {
    choices: hits.map((p) => ({ id: p.id, name: p.name, service: p.service })),
  });
}

export const playlist = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "playlist", description: "List account playlists, or play/queue/show one" },
    args: {
      name: { type: "positional", required: false, description: "playlist name (none: list them)" },
      source: { type: "string", description: "only spotify or ytmusic playlists" },
      shuffle: { type: "boolean", description: "shuffle while playing" },
      queue: { type: "boolean", description: "add to the end of the queue instead of playing now" },
      tracks: { type: "boolean", description: "list the playlist's tracks instead of playing it" },
    },
    run: ({ args }) => {
      const service = parseService(args.source);
      const name = args._.join(" ").trim();
      if (args.queue && args.tracks)
        throw new CliError("use either --queue or --tracks", Exit.usage);
      return withDaemon(ctx, async (client) => {
        if (!name) {
          const { playlists } = await client.call("playlists.list", service ? { service } : {});
          if (ctx.out.json) return ctx.out.data({ playlists });
          if (playlists.length === 0)
            return ctx.out.info("no playlists yet; log in with wv login, then wv sync");
          for (const p of playlists) {
            const owner = p.owner ? ` · ${p.owner}` : "";
            ctx.out.print(
              `${ctx.out.style("bold", BADGE[p.service])}  ${p.name}  ${ctx.out.style("dim", `${countLabel(p)}${owner}`)}`,
            );
          }
          return;
        }
        const p = await findPlaylist(ctx, client, name, service);
        if (args.tracks) {
          const page = await client.call("playlists.get", { id: p.id, limit: 500 });
          if (ctx.out.json) return ctx.out.data({ ...page });
          ctx.out.print(`${ctx.out.style("bold", p.name)}  ${ctx.out.style("dim", countLabel(p))}`);
          for (const it of page.items) {
            ctx.out.print(
              `${String(it.index + 1).padStart(4)}  ${trackLine(it.track)}  ${ctx.out.style("dim", formatClock(it.track.durationMs))}`,
            );
          }
          if (page.total > page.items.length)
            ctx.out.info(`… ${page.total - page.items.length} more (--json for paging)`);
          return;
        }
        const target = { playlist: p.id };
        if (args.queue) {
          const view = await client.call("queue.add", { target, position: "end" });
          if (ctx.out.json) return ctx.out.data({ ...view });
          return ctx.out.info(`Queued ${p.name} (${view.items.length} in queue)`);
        }
        const params: Params<"player.play"> = { target };
        if (args.shuffle) params.shuffle = true;
        return show(ctx, await client.call("player.play", params));
      });
    },
  });

export const liked = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "liked", description: "Liked tracks across accounts (newest first)" },
    args: {
      source: { type: "string", description: "only spotify or ytmusic likes" },
      limit: { type: "string", description: "how many to list (default 50)" },
      play: { type: "boolean", description: "play them instead of listing" },
      shuffle: { type: "boolean", description: "with --play: shuffle" },
    },
    run: ({ args }) => {
      const service = parseService(args.source);
      const limit = args.limit === undefined ? 50 : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500)
        throw new CliError("--limit must be 1–500", Exit.usage);
      return withDaemon(ctx, async (client) => {
        if (args.play) {
          const params: Params<"player.play"> = {
            target: { liked: true, ...(service ? { service } : {}) },
          };
          if (args.shuffle) params.shuffle = true;
          return show(ctx, await client.call("player.play", params));
        }
        const page = await client.call("library.tracks", {
          view: "liked",
          limit,
          ...(service ? { service } : {}),
        });
        if (ctx.out.json) return ctx.out.data({ ...page });
        if (page.total === 0)
          return ctx.out.info("no liked tracks yet; log in with wv login, then wv sync");
        for (const it of page.items) {
          const badges = it.services.map((s) => BADGE[s]).join("+");
          ctx.out.print(
            `${ctx.out.style("bold", badges.padEnd(3))} ${trackLine(it.track)}  ${ctx.out.style("dim", formatClock(it.track.durationMs))}`,
          );
        }
        if (page.total > page.items.length)
          ctx.out.info(`… ${page.total - page.items.length} more (--limit)`);
      });
    },
  });

function syncSummary(ctx: CliContext, r: SyncResultView) {
  if (r.services.length === 0) return ctx.out.info("nothing to sync; log in with wv login first");
  for (const s of r.services) {
    if (s.ok)
      ctx.out.print(
        `${s.service} (${s.provider}): ${s.playlists} playlists (${s.playlistsFetched} updated), ${s.likes} likes`,
      );
    else
      ctx.out.error(`${s.service} (${s.provider}): ${ctx.out.style("red", s.error ?? "failed")}`);
  }
}

export const sync = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "sync", description: "Pull playlists and likes from the logged-in accounts now" },
    args: { source: { type: "string", description: "only spotify or ytmusic" } },
    run: ({ args }) => {
      const service = parseService(args.source);
      return withDaemon(ctx, async (client) => {
        if (!ctx.out.json && !ctx.globals.quiet && process.stderr.isTTY) {
          await client.subscribe(["sync.progress"], (topic, params) => {
            if (topic !== "sync.progress") return;
            const p = params as {
              service: string;
              phase: string;
              done: number;
              total: number | null;
            };
            const of = p.total !== null ? ` ${p.done}/${p.total}` : "";
            process.stderr.write(`\r\u001b[2K${p.service}: ${p.phase}${of}`);
          });
        }
        const r = await client.call("playlists.sync", service ? { services: [service] } : {});
        if (process.stderr.isTTY && !ctx.out.json) process.stderr.write("\r\u001b[2K");
        if (ctx.out.json) return ctx.out.data({ ...r });
        syncSummary(ctx, r);
        if (r.services.some((s) => !s.ok)) process.exitCode = Exit.provider;
      });
    },
  });
