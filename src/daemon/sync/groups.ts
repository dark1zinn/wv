import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/log.ts";
import {
  confirmGroup,
  type GroupRow,
  journal,
  raiseIssue,
  setGroupBase,
} from "../../db/repo/groups.ts";
import { getTracks } from "../../db/repo/library.ts";
import {
  type AccountService,
  getPlaylist,
  type PlaylistItemRow,
  type PlaylistRow,
  playlistItemRows,
} from "../../db/repo/playlists.ts";
import type {
  GroupPlanView,
  GroupSyncView,
  GroupView,
  PlanSideView,
  TrackInfo,
} from "../../ipc/protocol.ts";
import type { AccountProvider, PlaylistRemoval } from "../../providers/types.ts";
import { playlistView } from "../accounts.ts";
import { trackInfo } from "../player.ts";
import type { LinkResolution, LinkResolver } from "./links.ts";
import { mergePlaylists, type SideItem } from "./merge.ts";

/**
 * Linked playlist groups (PLAN §7.3): plan a group's sync from the stored playlists with the three-way merge, and
 * apply it to the providers. A dry run and the real run go through the same planning, so the dry run shows exactly
 * what gets written (M4 acceptance). Every write is journaled so `wv sync undo` can revert the run.
 */

export interface GroupSyncDeps {
  db: Database;
  log: Logger;
  links: LinkResolver;
  /** The logged-in provider serving a service, null when there is none. */
  provider(service: AccountService): AccountProvider | null;
  /** Refetch one playlist's items after writing to it. */
  refresh(p: AccountProvider, row: PlaylistRow): Promise<boolean>;
  /** Whether a group's first mirror/push run needs the user's approval (`sync.mirror_confirm_first_run`). */
  confirmFirstRun: boolean;
  now?: () => number;
}

interface Side {
  service: AccountService;
  row: PlaylistRow;
  provider: AccountProvider;
  items: PlaylistItemRow[];
}

interface SidePlan {
  side: Side;
  add: { trackId: number; externalId: string }[];
  remove: { trackId: number; removal: PlaylistRemoval }[];
  unresolved: LinkResolution[];
}

interface Planned {
  result: number[];
  sides: SidePlan[];
}

type Skip = NonNullable<GroupSyncView["skipped"]>;

/** Per-group payload of a journaled base change, so undo can put the previous base back. */
export interface BasePayload {
  groupId: number;
  base: number[] | null;
  baseAt: number | null;
}

/** Distinct track ids in first-occurrence order. */
function distinct(ids: number[]): number[] {
  return [...new Set(ids)];
}

export class GroupSync {
  readonly #d: GroupSyncDeps;
  readonly #now: () => number;

  constructor(deps: GroupSyncDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
  }

  view(g: GroupRow): GroupView {
    const { db } = this.#d;
    const members = g.members
      .map((id) => getPlaylist(db, id))
      .filter((p): p is PlaylistRow => p !== null);
    const tracks = new Set<number>();
    for (const m of members) for (const r of playlistItemRows(db, m.id)) tracks.add(r.trackId);
    return {
      id: g.id,
      name: g.name,
      mode: g.mode,
      primary: g.primary,
      members: members.map(playlistView),
      confirmed: g.confirmedAt !== null,
      baseAt: g.baseAt,
      trackCount: tracks.size,
    };
  }

  /** The group's sides, primary first, or why it can't be synced. */
  #sides(g: GroupRow): Side[] | Skip {
    const { db } = this.#d;
    const rows = g.members
      .map((id) => getPlaylist(db, id))
      .filter((p): p is PlaylistRow => p !== null);
    if (rows.length < 2 || rows.some((r) => r.syncedAt === null)) return "not-pulled";
    rows.sort((a, b) => Number(b.service === g.primary) - Number(a.service === g.primary));
    const sides: Side[] = [];
    for (const row of rows.slice(0, 2)) {
      const provider = this.#d.provider(row.service);
      if (!provider) return "logged-out";
      sides.push({ service: row.service, row, provider, items: playlistItemRows(db, row.id) });
    }
    return sides;
  }

  async #plan(g: GroupRow, sides: Side[], record: boolean): Promise<Planned> {
    const [primary, secondary] = sides as [Side, Side];
    const toSide = (s: Side): SideItem[] =>
      s.items.map((i) => ({ trackId: i.trackId, addedAt: i.addedAt ?? i.seenAt }));
    const merged = mergePlaylists({
      mode: g.mode === "push" ? "push" : "mirror",
      base: g.base,
      baseAt: g.baseAt,
      primary: toSide(primary),
      secondary: toSide(secondary),
    });
    const pairs = [
      [primary, merged.primary],
      [secondary, merged.secondary],
    ] as const;
    const resolutions: LinkResolution[][] = [];
    for (const [side, ops] of pairs) {
      resolutions.push(
        ops.add.length
          ? await this.#d.links.resolve(ops.add, side.service, side.provider, {
              playlistId: side.row.id,
              record,
            })
          : [],
      );
    }
    // Linking may find that two catalog entries are one song (an item the other side's entry already owns). Map
    // those to one id, then drop adds a side already has: by that id or by the very same service item.
    const sameAs = new Map<number, number>();
    for (const list of resolutions)
      for (const r of list) if (r.sameAs !== undefined) sameAs.set(r.trackId, r.sameAs);
    const canon = (id: number): number => {
      let cur = id;
      for (let hops = 0; sameAs.has(cur) && hops < 10; hops++) cur = sameAs.get(cur)!;
      return cur;
    };

    const plans: SidePlan[] = [];
    pairs.forEach(([side, ops], i) => {
      const resolved = resolutions[i]!;
      const haveIds = new Set(side.items.map((r) => canon(r.trackId)));
      const haveItems = new Set(side.items.map((r) => r.externalId));
      const add: SidePlan["add"] = [];
      for (const x of resolved) {
        if (!x.externalId) continue;
        const trackId = canon(x.trackId);
        if (haveIds.has(trackId) || haveItems.has(x.externalId)) continue;
        haveIds.add(trackId);
        haveItems.add(x.externalId);
        add.push({ trackId, externalId: x.externalId });
      }
      const removeSet = new Set(ops.remove);
      const remove: SidePlan["remove"] = [];
      const seen = new Set<string>();
      for (const r of side.items) {
        if (!removeSet.has(r.trackId)) continue;
        // Providers that remove by row need every row; the rest remove every row of an id at once.
        const key = r.itemId ?? r.externalId;
        if (seen.has(key)) continue;
        seen.add(key);
        remove.push({
          trackId: r.trackId,
          removal: r.itemId ? { id: r.externalId, itemId: r.itemId } : { id: r.externalId },
        });
      }
      plans.push({
        side,
        add,
        remove,
        unresolved: resolved.filter((x) => x.externalId === null && !x.skipped),
      });
    });
    return { result: merged.result.map(canon), sides: plans };
  }

  #planView(g: GroupRow, p: Planned): GroupPlanView {
    const ids = distinct(
      p.sides.flatMap((s) => [
        ...s.add.map((a) => a.trackId),
        ...s.remove.map((r) => r.trackId),
        ...s.unresolved.map((u) => u.trackId),
      ]),
    );
    const info = new Map(getTracks(this.#d.db, ids).map((t) => [t.id, trackInfo(t)]));
    const pick = (id: number): TrackInfo[] => {
      const t = info.get(id);
      return t ? [t] : [];
    };
    const sides: PlanSideView[] = p.sides.map((s) => ({
      service: s.side.service,
      playlistId: s.side.row.id,
      playlistName: s.side.row.name,
      add: s.add.flatMap((a) => pick(a.trackId)),
      // One entry per track even when several rows of it go.
      remove: distinct(s.remove.map((r) => r.trackId)).flatMap(pick),
      unresolved: s.unresolved.flatMap((u) =>
        pick(u.trackId).map((track) => ({
          track,
          reason: u.reason ?? "unmatched",
          ...(u.score !== undefined ? { score: u.score } : {}),
        })),
      ),
    }));
    return {
      groupId: g.id,
      name: g.name,
      mode: g.mode,
      sides,
      empty: sides.every((s) => s.add.length === 0 && s.remove.length === 0),
    };
  }

  /** The plan a sync would apply now, writing nothing (no links, issues or provider writes). */
  async dryRun(g: GroupRow): Promise<GroupSyncView> {
    if (g.mode === "view")
      return { groupId: g.id, name: g.name, plan: null, applied: false, skipped: "view" };
    const sides = this.#sides(g);
    if (typeof sides === "string")
      return { groupId: g.id, name: g.name, plan: null, applied: false, skipped: sides };
    const plan = this.#planView(g, await this.#plan(g, sides, false));
    return { groupId: g.id, name: g.name, plan, applied: false };
  }

  /**
   * Plan and apply a group's sync. Unconfirmed mirror/push groups are only planned unless `confirm` (PLAN §7.3:
   * review before the first run). Writes are journaled under `runId`.
   */
  async sync(g: GroupRow, opts: { runId: string; confirm: boolean }): Promise<GroupSyncView> {
    const { db, log } = this.#d;
    if (g.mode === "view")
      return { groupId: g.id, name: g.name, plan: null, applied: false, skipped: "view" };
    if (g.confirmedAt === null && this.#d.confirmFirstRun && !opts.confirm) {
      const preview = await this.dryRun(g);
      return { ...preview, skipped: preview.skipped ?? "unconfirmed" };
    }
    const sides = this.#sides(g);
    if (typeof sides === "string")
      return { groupId: g.id, name: g.name, plan: null, applied: false, skipped: sides };
    const planned = await this.#plan(g, sides, true);
    const view = this.#planView(g, planned);
    const now = this.#now();
    if (g.confirmedAt === null) confirmGroup(db, g.id, now);

    let error: string | undefined;
    const touched: SidePlan[] = [];
    for (const sp of planned.sides) {
      if (sp.add.length === 0 && sp.remove.length === 0) continue;
      const { provider, row } = sp.side;
      try {
        if (sp.remove.length > 0) {
          await provider.playlistRemove(
            row.externalId,
            sp.remove.map((r) => r.removal),
          );
          for (const r of sp.remove) {
            journal(
              db,
              {
                runId: opts.runId,
                op: "remove",
                provider: provider.id,
                target: row.externalId,
                payload: { playlistId: row.id, trackId: r.trackId, externalId: r.removal.id },
              },
              this.#now(),
            );
          }
        }
        if (sp.add.length > 0) {
          await provider.playlistAdd(
            row.externalId,
            sp.add.map((a) => a.externalId),
          );
          for (const a of sp.add) {
            journal(
              db,
              {
                runId: opts.runId,
                op: "add",
                provider: provider.id,
                target: row.externalId,
                payload: { playlistId: row.id, trackId: a.trackId, externalId: a.externalId },
              },
              this.#now(),
            );
          }
        }
        touched.push(sp);
      } catch (e) {
        error = `${row.name} (${row.service}): ${(e as Error).message}`;
        log.warn("group write failed", { group: g.id, playlist: row.id, error: e });
        raiseIssue(
          db,
          {
            kind: "write_failed",
            service: row.service,
            trackId: null,
            playlistId: row.id,
            detail: error,
          },
          this.#now(),
        );
        touched.push(sp);
      }
    }

    // What both sides hold now is the next base: items that couldn't be written to one side stay out of it, so the
    // next merge treats them as additions (retried) instead of removals.
    for (const sp of touched) {
      try {
        await this.#d.refresh(sp.side.provider, sp.side.row);
      } catch (e) {
        log.warn("refresh after group write failed", {
          group: g.id,
          playlist: sp.side.row.id,
          error: e,
        });
      }
    }
    const [a, b] = sides.map(
      (s) => new Set(playlistItemRows(db, s.row.id).map((r) => r.trackId)),
    ) as [Set<number>, Set<number>];
    const primaryOrder = distinct(playlistItemRows(db, sides[0]!.row.id).map((r) => r.trackId));
    const base = primaryOrder.filter((id) => a.has(id) && b.has(id));
    const previous: BasePayload = { groupId: g.id, base: g.base, baseAt: g.baseAt };
    if (touched.length > 0) {
      journal(
        db,
        { runId: opts.runId, op: "base", provider: "", target: String(g.id), payload: previous },
        this.#now(),
      );
    }
    setGroupBase(db, g.id, base, this.#now());
    return { groupId: g.id, name: g.name, plan: view, applied: true, ...(error ? { error } : {}) };
  }
}
