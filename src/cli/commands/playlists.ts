import { defineCommand } from "citty";
import { formatClock } from "../../core/time.ts";
import type { RpcClient } from "../../ipc/client.ts";
import type { GroupView, Notifications, PlaylistView, SyncResultView } from "../../ipc/protocol.ts";
import { IssueActionSchema, type Params } from "../../ipc/schema.ts";
import { positional } from "../args.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { trackLine } from "../format.ts";
import {
  BADGE,
  confirmHint,
  groupBadge,
  groupResultLines,
  issueTable,
  matchGroups,
  matchPlaylistOrGroup,
  matchTier,
  type Named,
  parseLinkMode,
  parseService,
  planLines,
  shellQuote,
} from "../groups.ts";
import { type Choice, pick } from "../picker.ts";
import { askYesNo } from "../prompt.ts";
import { withSubCommands } from "../subcommands.ts";
import { show } from "./playback.ts";

/**
 * `wv playlist`, `wv sync`, `wv library liked` (PLAN §7.3, §16): account playlists, linked playlist groups and likes
 * pulled by the daemon.
 */

function countLabel(p: PlaylistView): string {
  const n = p.trackCount ?? p.itemCount;
  const unsynced = p.syncedAt === null ? ", not synced yet" : "";
  return `${n} track${n === 1 ? "" : "s"}${unsynced}`;
}

function groupLabel(g: GroupView): string {
  const n = `${g.trackCount} track${g.trackCount === 1 ? "" : "s"}`;
  return [g.mode, n, g.confirmed || g.mode === "view" ? null : "unconfirmed"]
    .filter(Boolean)
    .join(" · ");
}

function playlistChoice(p: PlaylistView): Choice<PlaylistView> {
  return {
    label: p.name,
    detail: `${BADGE[p.service]} · ${countLabel(p)}${p.owner ? ` · ${p.owner}` : ""}`,
    value: p,
  };
}

function groupChoice(g: GroupView): Choice<GroupView> {
  return { label: g.name, detail: `${groupBadge(g)} · group · ${groupLabel(g)}`, value: g };
}

const interactive = (ctx: CliContext) =>
  !ctx.out.json && !!process.stdin.isTTY && !!process.stderr.isTTY;

/** One of several name matches: the picker on a TTY, otherwise exit 4 with the choices. */
async function chooseOne<T>(
  ctx: CliContext,
  name: string,
  what: string,
  hits: T[],
  choice: (hit: T) => Choice<T>,
  describe: (hit: T) => Record<string, unknown>,
): Promise<T> {
  if (hits.length === 0) throw new CliError(`no ${what} matches "${name}"`, Exit.notFound);
  if (hits.length === 1) return hits[0]!;
  if (interactive(ctx)) {
    const chosen = await pick(`Which ${what}?`, hits.map(choice));
    if (!chosen) throw new CliError("canceled", Exit.error);
    return chosen;
  }
  throw new CliError(`"${name}" matches ${hits.length} ${what}s`, Exit.ambiguous, {
    choices: hits.map(describe),
  });
}

const describePlaylist = (p: PlaylistView) => ({ id: p.id, name: p.name, service: p.service });
const describeGroup = (g: GroupView) => ({ groupId: g.id, name: g.name, mode: g.mode });

/** Find a playlist by name: exact (case-insensitive), then prefix, then substring; several → picker or exit 4. */
function findPlaylist(
  ctx: CliContext,
  playlists: PlaylistView[],
  name: string,
): Promise<PlaylistView> {
  const hits = matchTier(playlists, name, (p) => [p.name]);
  return chooseOne(ctx, name, "playlist", hits, playlistChoice, describePlaylist);
}

/** A group by its name or a member playlist's name. */
function findGroup(ctx: CliContext, groups: GroupView[], name: string): Promise<GroupView> {
  return chooseOne(ctx, name, "group", matchGroups(groups, name), groupChoice, describeGroup);
}

/** `wv playlist NAME` and `wv download --playlist NAME`: a group or a playlist (a group wins over its own members). */
export function findPlaylistOrGroup(
  ctx: CliContext,
  playlists: PlaylistView[],
  groups: GroupView[],
  name: string,
): Promise<Named> {
  return chooseOne(
    ctx,
    name,
    "playlist",
    matchPlaylistOrGroup(playlists, groups, name),
    (it): Choice<Named> =>
      "group" in it
        ? { ...groupChoice(it.group), value: it }
        : { ...playlistChoice(it.playlist), value: it },
    (it) =>
      "group" in it
        ? { kind: "group", ...describeGroup(it.group) }
        : { kind: "playlist", ...describePlaylist(it.playlist) },
  );
}

function printGroupResults(ctx: CliContext, r: SyncResultView, groupId?: number) {
  for (const g of r.groups) {
    if (groupId !== undefined && g.groupId !== groupId) continue;
    for (const line of groupResultLines(g, ctx.out)) ctx.out.print(line);
  }
  if (r.runId) ctx.out.print(ctx.out.style("dim", `run ${r.runId} (wv sync undo reverts it)`));
}

function failed(r: SyncResultView): boolean {
  return r.services.some((s) => !s.ok) || r.groups.some((g) => g.error !== undefined);
}

const link = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "link",
      description:
        "Link two playlists of different services into a group (no names: suggest pairs)",
    },
    args: {
      a: { type: "positional", required: false, description: "first playlist" },
      b: { type: "positional", required: false, description: "second playlist" },
      mode: {
        type: "string",
        description:
          "view, mirror (default; mirror:<service> sets whose order wins) or push:<service>",
      },
      name: { type: "string", description: "group name (default: the first playlist's)" },
      yes: { type: "boolean", description: "apply the first sync without asking" },
    },
    run: ({ args }) => {
      const names = args._;
      if (names.length !== 0 && names.length !== 2)
        throw new CliError("wv playlist link takes two playlist names", Exit.usage);
      const { mode, primary } = parseLinkMode(args.mode ?? "mirror");
      return withDaemon(ctx, async (client) => {
        if (names.length === 0) {
          const { pairs } = await client.call("playlists.suggest", {});
          if (ctx.out.json) return ctx.out.data({ pairs });
          if (pairs.length === 0)
            return ctx.out.info("no unlinked playlists with the same name on both services");
          for (const { a, b } of pairs)
            ctx.out.print(
              `wv playlist link ${shellQuote(a.name)} ${shellQuote(b.name)}  ${ctx.out.style("dim", `${BADGE[a.service]} ↔ ${BADGE[b.service]}`)}`,
            );
          return;
        }
        const { playlists } = await client.call("playlists.list", {});
        // The usual case is the same name on both services: when the names allow exactly one cross-service pair,
        // take it without asking.
        const candA = matchTier(playlists, names[0]!, (p) => [p.name]);
        const candB = matchTier(playlists, names[1]!, (p) => [p.name]);
        const pairs = new Map<string, [PlaylistView, PlaylistView]>();
        for (const x of candA)
          for (const y of candB)
            if (x.service !== y.service) pairs.set([x.id, y.id].sort().join(":"), [x, y]);
        const only = pairs.size === 1 ? [...pairs.values()][0] : undefined;
        const a = only?.[0] ?? (await findPlaylist(ctx, playlists, names[0]!));
        const others = playlists.filter((p) => p.service !== a.service);
        if (matchTier(others, names[1]!, (p) => [p.name]).length === 0) {
          const same = matchTier(playlists, names[1]!, (p) => [p.name]).length > 0;
          throw new CliError(
            same
              ? `"${names[1]}" is only on ${a.service} too; link playlists of different services`
              : `no playlist matches "${names[1]}"`,
            same ? Exit.usage : Exit.notFound,
          );
        }
        const b = only?.[1] ?? (await findPlaylist(ctx, others, names[1]!));
        const params: Params<"playlists.link"> = { ids: [a.id, b.id], mode };
        if (primary) params.primary = primary;
        if (args.name) params.name = args.name;
        const res = await client.call("playlists.link", params);
        const { group, plan } = res;
        const linked = `linked ${ctx.out.style("bold", group.name)}  ${ctx.out.style("dim", `${groupBadge(group)} · ${group.mode}${group.primary ? ` (${group.primary} first)` : ""}`)}`;
        if (mode === "view" || !plan) {
          if (ctx.out.json) return ctx.out.data({ ...res });
          return ctx.out.print(linked);
        }
        if (!ctx.out.json) {
          ctx.out.print(linked);
          for (const line of planLines(plan, ctx.out)) ctx.out.print(line);
        }
        let apply = !!args.yes;
        if (!apply && interactive(ctx)) apply = await askYesNo("Apply this plan now?");
        if (!apply) {
          if (ctx.out.json) return ctx.out.data({ ...res });
          return ctx.out.info(`not applied; to apply it later: ${confirmHint(group.name)}`);
        }
        const r = await client.call("playlists.sync", { groupId: group.id, confirm: true });
        if (failed(r)) process.exitCode = Exit.provider;
        if (ctx.out.json) return ctx.out.data({ ...res, sync: r });
        for (const s of r.services)
          if (!s.ok)
            ctx.out.error(
              `${s.service} (${s.provider}): ${ctx.out.style("red", s.error ?? "failed")}`,
            );
        printGroupResults(ctx, r, group.id);
      });
    },
  });

const unlink = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "unlink", description: "Dissolve a playlist group (the playlists stay)" },
    args: {
      name: positional({
        many: true,
        required: true,
        description: "group or member playlist name",
      }),
    },
    run: ({ args }) =>
      withDaemon(ctx, async (client) => {
        const { groups } = await client.call("playlists.list", {});
        const group = await findGroup(ctx, groups, args._.join(" "));
        await client.call("playlists.unlink", { groupId: group.id });
        if (ctx.out.json) return ctx.out.data({ ok: true, groupId: group.id });
        ctx.out.print(`unlinked ${ctx.out.style("bold", group.name)}`);
      }),
  });

const create = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "create", description: "Create an empty playlist on a service" },
    args: {
      name: positional({ many: true, required: true, description: "playlist name" }),
      on: { type: "string", required: true, description: "spotify or ytmusic" },
      description: { type: "string", description: "playlist description" },
    },
    run: ({ args }) => {
      const service = parseService(args.on, "--on");
      if (!service) throw new CliError("--on spotify|ytmusic is required", Exit.usage);
      return withDaemon(ctx, async (client) => {
        const p = await client.call("playlists.create", {
          name: args._.join(" "),
          service,
          ...(args.description !== undefined ? { description: args.description } : {}),
        });
        if (ctx.out.json) return ctx.out.data({ ...p });
        ctx.out.print(`created ${ctx.out.style("bold", p.name)} on ${p.service}`);
      });
    },
  });

function printGroupTracks(ctx: CliContext, g: GroupView) {
  if (ctx.out.json) return ctx.out.data({ group: g });
  ctx.out.print(
    `${ctx.out.style("bold", groupBadge(g))}  ${ctx.out.style("bold", g.name)}  ${ctx.out.style("dim", groupLabel(g))}`,
  );
  for (const m of g.members)
    ctx.out.print(`  ${BADGE[m.service]}  ${m.name}  ${ctx.out.style("dim", countLabel(m))}`);
}

export const playlist = (ctx: CliContext) =>
  withSubCommands(
    defineCommand({
      meta: {
        name: "playlist",
        description:
          "List playlists and groups, or play/queue/show one (also: link, unlink, create)",
      },
      args: {
        name: positional({
          many: true,
          required: false,
          description: "playlist or group name (none: list them)",
        }),
        source: { type: "string", description: "only spotify or ytmusic playlists" },
        shuffle: { type: "boolean", description: "shuffle while playing" },
        queue: {
          type: "boolean",
          description: "add to the end of the queue instead of playing now",
        },
        tracks: { type: "boolean", description: "list the tracks instead of playing" },
      },
      run: ({ args }) => {
        const service = parseService(args.source);
        const name = args._.join(" ").trim();
        if (args.queue && args.tracks)
          throw new CliError("use either --queue or --tracks", Exit.usage);
        return withDaemon(ctx, async (client) => {
          const { playlists, groups } = await client.call(
            "playlists.list",
            service ? { service } : {},
          );
          if (!name) {
            if (ctx.out.json) return ctx.out.data({ playlists, groups });
            if (playlists.length === 0 && groups.length === 0)
              return ctx.out.info("no playlists yet; log in with wv login, then wv sync");
            for (const g of groups) {
              const unconfirmed = !g.confirmed && g.mode !== "view";
              const label = groupLabel(g);
              ctx.out.print(
                `${ctx.out.style("bold", groupBadge(g).padEnd(3))}  ${g.name}  ${ctx.out.style(unconfirmed ? "yellow" : "dim", label)}`,
              );
            }
            for (const p of playlists) {
              const owner = p.owner ? ` · ${p.owner}` : "";
              ctx.out.print(
                `${ctx.out.style("bold", BADGE[p.service].padEnd(3))}  ${p.name}  ${ctx.out.style("dim", `${countLabel(p)}${owner}`)}`,
              );
            }
            return;
          }
          const hit = await findPlaylistOrGroup(ctx, playlists, service ? [] : groups, name);
          const label = "group" in hit ? hit.group.name : hit.playlist.name;
          if (args.tracks) {
            if ("group" in hit) return printGroupTracks(ctx, hit.group);
            return printPlaylistTracks(ctx, client, hit.playlist);
          }
          const target = "group" in hit ? { group: hit.group.id } : { playlist: hit.playlist.id };
          if (args.queue) {
            const view = await client.call("queue.add", { target, position: "end" });
            if (ctx.out.json) return ctx.out.data({ ...view });
            return ctx.out.info(`Queued ${label} (${view.items.length} in queue)`);
          }
          const params: Params<"player.play"> = { target };
          if (args.shuffle) params.shuffle = true;
          return show(ctx, await client.call("player.play", params));
        });
      },
    }),
    { link: link(ctx), unlink: unlink(ctx), create: create(ctx) },
  );

async function printPlaylistTracks(ctx: CliContext, client: RpcClient, p: PlaylistView) {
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
}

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
          // --service lists that account's likes: only its badge, as before TrackInfo carried every service.
          const liked = service ? it.track.liked.filter((s) => s === service) : it.track.liked;
          const badges = liked.map((s) => BADGE[s]).join("+");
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
  if (r.services.length === 0) ctx.out.info("nothing to pull; log in with wv login first");
  for (const s of r.services) {
    if (s.ok)
      ctx.out.print(
        `${s.service} (${s.provider}): ${s.playlists} playlists (${s.playlistsFetched} updated), ${s.likes} likes`,
      );
    else
      ctx.out.error(`${s.service} (${s.provider}): ${ctx.out.style("red", s.error ?? "failed")}`);
  }
  printGroupResults(ctx, r);
}

const undo = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "undo", description: "Revert the writes of the last sync or like" },
    run: () =>
      withDaemon(ctx, async (client) => {
        const r = await client.call("sync.undo", {});
        if (r.failed.length > 0) process.exitCode = Exit.provider;
        if (ctx.out.json) return ctx.out.data({ ...r });
        if (r.runId === null) return ctx.out.info("nothing to undo");
        ctx.out.print(
          `reverted ${r.reverted} change${r.reverted === 1 ? "" : "s"} of run ${r.runId}`,
        );
        for (const f of r.failed) ctx.out.error(`${f.op}: ${ctx.out.style("red", f.error)}`);
        for (const name of r.paused)
          ctx.out.print(
            `${ctx.out.style("bold", name)} won't sync on its own until you confirm its next plan: ${confirmHint(name)}`,
          );
      }),
  });

const issues = (ctx: CliContext) =>
  defineCommand({
    meta: { name: "issues", description: "Tracks sync couldn't match or write" },
    run: () =>
      withDaemon(ctx, async (client) => {
        const { issues } = await client.call("sync.issues", {});
        if (ctx.out.json) return ctx.out.data({ issues });
        if (issues.length === 0) return ctx.out.info("no sync issues");
        const [head, ...rows] = issueTable(issues);
        ctx.out.print(ctx.out.style("dim", head!));
        for (const row of rows) ctx.out.print(row);
        ctx.out.info(
          ctx.out.style("dim", "resolve: wv sync resolve ID skip | retry | link EXTERNAL_ID"),
        );
      }),
  });

const resolve = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "resolve",
      description: "Resolve a sync issue: ID skip | retry | link EXTERNAL_ID",
    },
    args: {
      id: { type: "positional", required: true, description: "issue id (wv sync issues)" },
      action: { type: "positional", required: true, description: "skip, retry or link" },
      external_id: {
        type: "positional",
        required: false,
        description: "for link: the service's id of the right track",
      },
    },
    run: ({ args }) => {
      const issueId = Number(args.id);
      if (!Number.isInteger(issueId) || issueId < 1)
        throw new CliError("ID must be an issue id from wv sync issues", Exit.usage);
      const action = IssueActionSchema.options.find((a) => a === args.action);
      if (!action)
        throw new CliError(
          `unknown action ${args.action}; expected skip, retry or link`,
          Exit.usage,
        );
      if ((action === "link") !== (args.external_id !== undefined))
        throw new CliError(
          action === "link" ? "link needs EXTERNAL_ID" : `${action} takes no EXTERNAL_ID`,
          Exit.usage,
        );
      return withDaemon(ctx, async (client) => {
        const issue = await client.call("sync.resolve", {
          issueId,
          action,
          ...(args.external_id !== undefined ? { externalId: args.external_id } : {}),
        });
        if (ctx.out.json) return ctx.out.data({ ...issue });
        const done = { skip: "skipped", retry: "will retry", link: "linked" }[action];
        ctx.out.print(`issue ${issueId}: ${done}`);
      });
    },
  });

export const sync = (ctx: CliContext) =>
  withSubCommands(
    defineCommand({
      meta: {
        name: "sync",
        description:
          "Pull playlists and likes now, then sync linked groups (also: undo, issues, resolve)",
      },
      args: {
        source: { type: "string", description: "only pull spotify or ytmusic" },
        "dry-run": { type: "boolean", description: "pull and plan, but write nothing" },
        playlist: { type: "string", description: "only sync this group (or a member's group)" },
        confirm: { type: "boolean", description: "with --playlist: approve its first sync" },
      },
      run: ({ args }) => {
        const service = parseService(args.source);
        if (args.confirm && !args.playlist)
          throw new CliError("--confirm needs --playlist NAME", Exit.usage);
        return withDaemon(ctx, async (client) => {
          const params: Params<"playlists.sync"> = {};
          if (service) params.services = [service];
          if (args["dry-run"]) params.dryRun = true;
          if (args.confirm) params.confirm = true;
          if (args.playlist) {
            const { groups } = await client.call("playlists.list", {});
            params.groupId = (await findGroup(ctx, groups, args.playlist)).id;
          }
          if (!ctx.out.json && !ctx.globals.quiet && process.stderr.isTTY) {
            await client.subscribe(["sync.progress"], (topic, params) => {
              if (topic !== "sync.progress") return;
              const p = params as Notifications["sync.progress"];
              const of = p.total !== null ? ` ${p.done}/${p.total}` : "";
              process.stderr.write(`\r\u001b[2K${p.service}: ${p.phase}${of}`);
            });
          }
          const r = await client.call("playlists.sync", params);
          if (process.stderr.isTTY && !ctx.out.json) process.stderr.write("\r\u001b[2K");
          if (failed(r)) process.exitCode = Exit.provider;
          if (ctx.out.json) return ctx.out.data({ ...r });
          syncSummary(ctx, r);
        });
      },
    }),
    { undo: undo(ctx), issues: issues(ctx), resolve: resolve(ctx) },
  );
