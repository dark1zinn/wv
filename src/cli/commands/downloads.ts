import { defineCommand } from "citty";
import type { RpcClient } from "../../ipc/client.ts";
import type { DownloadStatus } from "../../ipc/protocol.ts";
import type { Params } from "../../ipc/schema.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import {
  applyEvent,
  countsLine,
  type DownloadEvent,
  enqueueRequest,
  enqueueSummary,
  type FollowState,
  followState,
  isActive,
  jobLine,
  mergeList,
  parseFormat,
  parseIds,
  parseLimit,
  parseStatuses,
  sortJobs,
} from "../downloads.ts";
import { CliError, Exit } from "../exit.ts";
import { hitTarget, resolveQuery } from "../resolve.ts";
import { withSubCommands } from "../subcommands.ts";
import { findPlaylistOrGroup } from "./playlists.ts";

/** `wv download` and `wv downloads` (PLAN §9.4, §16): queue jobs in the daemon, list, follow, cancel and retry them. */

export const download = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "download",
      description:
        "Download tracks into the library: a query, --playlist NAME, --liked or --current",
    },
    args: {
      query: { type: "positional", required: false, description: "track, album or artist" },
      track: { type: "boolean", description: "only match tracks" },
      album: { type: "boolean", description: "only match albums" },
      artist: { type: "boolean", description: "only match artists" },
      source: { type: "string", description: "only search here: local or ytmusic" },
      playlist: { type: "string", description: "a playlist or linked group" },
      liked: { type: "boolean", description: "every liked track" },
      service: { type: "string", description: "with --liked: only spotify or ytmusic likes" },
      current: { type: "boolean", description: "the playing track" },
      format: { type: "string", description: "opus, m4a or mp3 (default: library.format)" },
    },
    run: ({ args }) => {
      const req = enqueueRequest({ ...args, query: args._.join(" ").trim() });
      const format = parseFormat(args.format);
      return withDaemon(ctx, async (client) => {
        let params: Params<"downloads.enqueue">;
        if ("query" in req) {
          const hit = await resolveQuery(ctx, client, req.query, req.kinds, req.source);
          params = { target: hitTarget(hit) };
        } else if ("playlist" in req) {
          const { playlists, groups } = await client.call("playlists.list", {});
          const hit = await findPlaylistOrGroup(ctx, playlists, groups, req.playlist);
          params = {
            target: "group" in hit ? { group: hit.group.id } : { playlist: hit.playlist.id },
          };
        } else if ("liked" in req) {
          params = { target: req };
        } else {
          params = { current: true };
        }
        if (format) params.format = format;
        const r = await client.call("downloads.enqueue", params);
        if (ctx.out.json) return ctx.out.data({ ...r });
        ctx.out.print(enqueueSummary(r, ctx.out));
      });
    },
  });

/** How often `--follow` may refetch the list for titles and counts. */
const REFRESH_MS = 1000;
/** Coalesces redraws when several jobs report progress at once. */
const RENDER_MS = 100;

/**
 * `wv downloads --follow` until nothing is queued or running. A TTY redraws the list in place; a pipe gets one line
 * per status change; `--json` streams the events as NDJSON.
 */
async function follow(
  ctx: CliContext,
  client: RpcClient,
  listParams: Params<"downloads.list">,
  statuses: DownloadStatus[] | undefined,
): Promise<void> {
  const { out } = ctx;
  const icons = (await ctx.config()).ui.icons;
  const tty = !out.json && !!process.stdout.isTTY;
  const state: FollowState = followState();
  const shown = (s: DownloadStatus) => !statuses || statuses.includes(s);
  const finished = Promise.withResolvers<"done" | "detached" | "closed">();

  let lastFetch = 0;
  const refresh = async () => {
    await Bun.sleep(Math.max(0, lastFetch + REFRESH_MS - Date.now()));
    lastFetch = Date.now();
    mergeList(state, await client.call("downloads.list", listParams));
  };

  /** Without a TTY: the last status printed per job, so progress ticks print nothing. */
  const printed = new Map<number, DownloadStatus>();
  let drawn = 0;
  let renderTimer: Timer | undefined;
  const render = (final = false) => {
    clearTimeout(renderTimer);
    renderTimer = undefined;
    const jobs = sortJobs(state.jobs.values()).filter((j) => shown(j.status));
    // Cursor-up can't reach lines scrolled off the top, so the frame has to fit the screen.
    // A pty without a size reports 0 rows.
    const room = Math.max(1, (process.stdout.rows || 24) - 3);
    const visible = jobs.slice(0, room);
    const width = Math.max(0, ...visible.map((j) => String(j.id).length));
    const lines = visible.map((j) => jobLine(j, out, icons, width));
    if (jobs.length > visible.length) lines.push(out.style("dim", `… ${jobs.length - room} more`));
    lines.push(out.style("dim", `${countsLine(state.counts)}${final ? "" : " · Ctrl-C detaches"}`));
    // Autowrap off so a long line is clipped instead of wrapping, which would break the line count.
    process.stdout.write(
      `\u001b[?7l${drawn > 0 ? `\u001b[${drawn}F` : ""}\u001b[J${lines.join("\n")}\n\u001b[?7h`,
    );
    drawn = lines.length;
  };

  let done = false;
  const checkDone = async () => {
    if (done || isActive(state.counts)) return;
    // Local counts are a guess for jobs outside the list; only the daemon's counts end the follow.
    await refresh();
    if (!isActive(state.counts)) {
      done = true;
      finished.resolve("done");
    }
  };

  const onEvent = async (ev: DownloadEvent) => {
    if (out.json) out.data({ ...ev });
    const kind = applyEvent(state, ev);
    // Events carry no track: a job first seen here gets its title from the list, which also corrects the counts
    // (the job may already be counted under an earlier status).
    if (kind === "new") await refresh();
    if (tty) renderTimer ??= setTimeout(render, RENDER_MS);
    // Judged by the event itself: a list fetched meanwhile may already hold a later status, which would hide this one.
    else if (!out.json && printed.get(ev.id) !== ev.status) {
      printed.set(ev.id, ev.status);
      if (shown(ev.status))
        out.print(jobLine({ ...ev, track: state.jobs.get(ev.id)?.track ?? null }, out, icons));
    }
    await checkDone();
  };

  // Subscribe before listing so no event falls between the two; events wait for the list.
  const listed = Promise.withResolvers<void>();
  let chain = listed.promise;
  await client.subscribe(["download.progress"], (topic, params) => {
    if (topic !== "download.progress") return;
    chain = chain.then(() => onEvent(params as DownloadEvent)).catch(finished.reject);
  });
  lastFetch = Date.now();
  mergeList(state, await client.call("downloads.list", listParams));
  if (tty) {
    process.stdout.write("\u001b[?25l");
    render();
  } else if (!out.json) {
    const jobs = sortJobs(state.jobs.values());
    const width = Math.max(0, ...jobs.map((j) => String(j.id).length));
    for (const j of jobs) {
      printed.set(j.id, j.status);
      out.print(jobLine(j, out, icons, width));
    }
  }
  if (!isActive(state.counts)) {
    done = true;
    finished.resolve("done");
  }
  listed.resolve();

  const detach = () => finished.resolve("detached");
  process.once("SIGINT", detach);
  void client.closed.then(() => finished.resolve("closed"));
  let how: "done" | "detached" | "closed";
  try {
    how = await finished.promise;
    // Events that arrived before the final list are still queued; show them before the summary.
    if (how === "done") await chain;
  } finally {
    process.off("SIGINT", detach);
    if (tty) {
      render(true);
      process.stdout.write("\u001b[?25h");
    }
  }
  if (how === "closed")
    throw new CliError("the daemon closed the connection", Exit.daemonUnavailable);
  if (how === "detached")
    return out.info("detached; downloads continue in the daemon (wv downloads)");
  if (!tty && !out.json) out.print(out.style("dim", countsLine(state.counts)));
}

const cancel = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "cancel", description: "Cancel queued or running downloads: ID… or --all" },
    args: {
      ids: { type: "positional", required: false, description: "download ids (wv downloads)" },
      all: { type: "boolean", description: "every queued and running download" },
    },
    run: ({ args }) => {
      const ids = parseIds(args._);
      if (ids.length > 0 === !!args.all)
        throw new CliError("give download IDs or --all", Exit.usage);
      return withDaemon(ctx, async (client) => {
        const r = await client.call("downloads.cancel", args.all ? { all: true } : { ids });
        if (ctx.out.json) return ctx.out.data({ ...r });
        ctx.out.print(`canceled ${r.changed}`);
      });
    },
  });

const retry = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "retry",
      description: "Queue failed or canceled downloads again: ID… or --failed",
    },
    args: {
      ids: { type: "positional", required: false, description: "download ids (wv downloads)" },
      failed: { type: "boolean", description: "every failed download" },
    },
    run: ({ args }) => {
      const ids = parseIds(args._);
      if (ids.length > 0 === !!args.failed)
        throw new CliError("give download IDs or --failed", Exit.usage);
      return withDaemon(ctx, async (client) => {
        const r = await client.call("downloads.retry", args.failed ? { failed: true } : { ids });
        if (ctx.out.json) return ctx.out.data({ ...r });
        ctx.out.print(`queued ${r.changed} again`);
      });
    },
  });

export const downloads = (ctx: CliContext) =>
  withSubCommands(
    defineCommand({
      meta: {
        name: "downloads",
        description: "List download jobs, or --follow them (also: cancel, retry)",
      },
      args: {
        status: {
          type: "string",
          description: "only these: queued,running,done,failed,canceled",
        },
        limit: { type: "string", description: "how many jobs to list" },
        follow: { type: "boolean", description: "keep showing progress until all are finished" },
      },
      run: ({ args }) => {
        if (args._.length > 0)
          throw new CliError(
            `unknown subcommand ${args._[0]}; expected cancel or retry`,
            Exit.usage,
          );
        const status = parseStatuses(args.status);
        const limit = parseLimit(args.limit);
        const params: Params<"downloads.list"> = {
          ...(status ? { status } : {}),
          ...(limit !== undefined ? { limit } : {}),
        };
        return withDaemon(ctx, async (client) => {
          if (args.follow) return follow(ctx, client, params, status);
          const r = await client.call("downloads.list", params);
          if (ctx.out.json) return ctx.out.data({ ...r });
          if (r.jobs.length === 0) {
            const any = Object.values(r.counts).some((n) => n > 0);
            return ctx.out.info(
              any ? "no matching downloads" : "no downloads yet; queue some with wv download",
            );
          }
          const icons = (await ctx.config()).ui.icons;
          const jobs = sortJobs(r.jobs);
          const width = Math.max(...jobs.map((j) => String(j.id).length));
          for (const j of jobs) ctx.out.print(jobLine(j, ctx.out, icons, width));
          ctx.out.print(ctx.out.style("dim", countsLine(r.counts)));
        });
      },
    }),
    { cancel: cancel(ctx), retry: retry(ctx) },
  );
