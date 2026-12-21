import type { Database } from "bun:sqlite";
import type { Config } from "../../core/config/schema.ts";
import type { Logger } from "../../core/log.ts";
import {
  getGroup,
  journal,
  listGroups,
  markUndone,
  unconfirmGroup,
  pruneGroups,
  restoreGroupBase,
  runEntries,
  lastRun,
} from "../../db/repo/groups.ts";
import { linksForTrack } from "../../db/repo/links.ts";
import { type AccountService, getPlaylist, playlistItemRows } from "../../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import type {
  GroupSyncView,
  LikeResultView,
  Notifications,
  SyncResultView,
  UndoView,
} from "../../ipc/protocol.ts";
import type { ParsedParams } from "../../ipc/schema.ts";
import { type AccountProvider, type AccountProviderId, SERVICE_OF } from "../../providers/types.ts";
import type { BasePayload, GroupSync } from "./groups.ts";
import type { LinkResolver } from "./links.ts";
import type { LibraryPuller } from "./pull.ts";

/**
 * Sync runs (PLAN §7.2–§7.4): pull the accounts, sync linked groups, propagate likes when asked to, and write likes
 * from `wv like`. Every write is journaled under a run id so `wv sync undo` can revert the last run. Runs, likes and
 * undo are serialized: two writers on the same playlist would race.
 */

/** At most this many likes are copied to another service per run, so a first propagation doesn't burst. */
const PROPAGATE_PER_RUN = 50;

type Emit = <T extends keyof Notifications>(topic: T, params: Notifications[T]) => void;

export interface SyncServiceDeps {
  db: Database;
  log: Logger;
  config: Config;
  puller: LibraryPuller;
  groups: GroupSync;
  links: LinkResolver;
  /** One logged-in provider per service (all services, or the given ones). */
  providers(services?: AccountService[]): AccountProvider[];
  provider(service: AccountService): AccountProvider | null;
  emit: Emit;
  now?: () => number;
}

interface AddPayload {
  playlistId: number;
  trackId: number;
  externalId: string;
}

interface LikePayload {
  trackId: number;
  externalId: string;
  service: AccountService;
}

export class SyncService {
  readonly #d: SyncServiceDeps;
  readonly #now: () => number;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(deps: SyncServiceDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
  }

  /** Run `fn` after every earlier run/like/undo finished. */
  #lock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  #runId(prefix: string): string {
    return `${prefix}:${this.#now()}:${crypto.randomUUID().slice(0, 8)}`;
  }

  run(p: ParsedParams<"playlists.sync"> = {}): Promise<SyncResultView> {
    return this.#lock(async () => {
      const { db, log, groups, emit, config } = this.#d;
      const started = this.#now();
      const runId = this.#runId("sync");
      const pulled = await this.#d.puller.pull(this.#d.providers(p.services));
      pruneGroups(db);
      let targets = listGroups(db);
      if (p.groupId !== undefined) {
        const g = getGroup(db, p.groupId);
        if (!g) throw new RpcError(RpcCode.NOT_FOUND, `no playlist group with id ${p.groupId}`);
        targets = [g];
      }
      const results: GroupSyncView[] = [];
      let done = 0;
      for (const g of targets) {
        for (const s of new Set(g.members.map((m) => getPlaylist(db, m)?.service))) {
          if (s)
            emit("sync.progress", { service: s, phase: "groups", done, total: targets.length });
        }
        done++;
        try {
          results.push(
            p.dryRun
              ? await groups.dryRun(g)
              : await groups.sync(g, { runId, confirm: !!p.confirm && g.id === p.groupId }),
          );
        } catch (e) {
          log.warn("group sync failed", { group: g.id, error: e });
          results.push({
            groupId: g.id,
            name: g.name,
            plan: null,
            applied: false,
            error: (e as Error).message,
          });
        }
      }
      if (!p.dryRun && config.likes.propagate) await this.#propagate(runId);
      const wrote = runEntries(db, runId).length > 0;
      if (wrote) {
        const services = [
          ...new Set(this.#d.providers(p.services).map((x) => x.service)),
        ] as AccountService[];
        emit("library.changed", { kind: "sync", services });
      }
      return {
        services: pulled.services,
        groups: results,
        runId: wrote ? runId : null,
        durationMs: this.#now() - started,
      };
    });
  }

  /** Services likes go to (PLAN §7.2 `likes.write_to`), among the logged-in ones. */
  #likeTargets(): AccountService[] {
    const { config } = this.#d;
    const logged = this.#d.providers().map((p) => p.service as AccountService);
    const w = config.likes.write_to;
    if (w === "all") return logged;
    if (w === "primary") {
      for (const id of config.providers.metadata) {
        const s = SERVICE_OF[id];
        if (s !== "local" && logged.includes(s)) return [s];
      }
      return logged.slice(0, 1);
    }
    return logged.filter((s) => w.includes(s));
  }

  like(trackIds: number[], on: boolean): Promise<LikeResultView> {
    return this.#lock(async () => {
      const runId = this.#runId("like");
      const result: LikeResultView = { trackIds, on, services: [] };
      for (const service of this.#likeTargets()) {
        result.services.push(await this.#likeOn(service, trackIds, on, runId));
      }
      if (result.services.some((s) => s.applied > 0))
        this.#d.emit("library.changed", {
          kind: "sync",
          services: result.services.map((s) => s.service),
        });
      return result;
    });
  }

  async #likeOn(
    service: AccountService,
    trackIds: number[],
    on: boolean,
    runId: string,
  ): Promise<LikeResultView["services"][number]> {
    const { db, log, links } = this.#d;
    const provider = this.#d.provider(service);
    if (!provider)
      return {
        service,
        ok: false,
        applied: 0,
        unresolved: trackIds.length,
        error: "not logged in",
      };
    let pairs: { trackId: number; externalId: string }[];
    let unresolved: number;
    if (on) {
      const resolved = await links.resolve(trackIds, service, provider, {
        playlistId: null,
        record: true,
      });
      pairs = resolved.flatMap((r) =>
        r.externalId ? [{ trackId: r.trackId, externalId: r.externalId }] : [],
      );
      unresolved = resolved.filter((r) => r.externalId === null).length;
    } else {
      // Unliking only needs the item the service knows; any link will do.
      pairs = trackIds.flatMap((trackId) => {
        const l = linksForTrack(db, trackId, service)[0];
        return l ? [{ trackId, externalId: l.externalId }] : [];
      });
      unresolved = trackIds.length - pairs.length;
    }
    if (pairs.length === 0) return { service, ok: true, applied: 0, unresolved };
    try {
      await provider.setLiked(
        pairs.map((x) => x.externalId),
        on,
      );
    } catch (e) {
      log.warn("like failed", { service, error: e });
      return { service, ok: false, applied: 0, unresolved, error: (e as Error).message };
    }
    const now = this.#now();
    db.transaction(() => {
      for (const x of pairs) {
        if (on)
          db.query(
            "INSERT OR IGNORE INTO likes (track_id, provider, liked_at) VALUES (?, ?, ?)",
          ).run(x.trackId, service, now);
        else
          db.query("DELETE FROM likes WHERE track_id = ? AND provider = ?").run(x.trackId, service);
        const payload: LikePayload = { trackId: x.trackId, externalId: x.externalId, service };
        journal(
          db,
          { runId, op: on ? "like" : "unlike", provider: provider.id, target: "liked", payload },
          now,
        );
      }
    })();
    return { service, ok: true, applied: pairs.length, unresolved };
  }

  /** PLAN §7.2 `likes.propagate`: like on each service what is liked on another (adds only). */
  async #propagate(runId: string) {
    const { db } = this.#d;
    for (const service of this.#likeTargets()) {
      const missing = db
        .query<{ track_id: number }, [string, string, number]>(
          `SELECT track_id FROM likes WHERE provider <> ?1 GROUP BY track_id
           HAVING sum(provider = ?2) = 0 ORDER BY max(liked_at) DESC LIMIT ?3`,
        )
        .all(service, service, PROPAGATE_PER_RUN)
        .map((r) => r.track_id);
      if (missing.length > 0) await this.#likeOn(service, missing, true, runId);
    }
  }

  /** Revert the last run's writes, newest first (PLAN §7.3 `wv sync undo`). */
  undo(): Promise<UndoView> {
    return this.#lock(async () => {
      const { db, log, puller } = this.#d;
      const runId = lastRun(db);
      if (!runId) return { runId: null, reverted: 0, failed: [], paused: [] };
      const undoId = `undo:${runId}`;
      const entries = runEntries(db, runId).reverse();
      const view: UndoView = { runId, reverted: 0, failed: [], paused: [] };
      const touched = new Map<number, AccountProvider>();
      for (const e of entries) {
        try {
          if (e.op === "base") {
            const b = e.payload as BasePayload;
            restoreGroupBase(db, b.groupId, b.base, b.baseAt);
            // A mirror converges whatever base it gets: syncing again on its own would write the reverted changes
            // back (or new ones nobody chose). The group waits for the user to review its next plan instead.
            unconfirmGroup(db, b.groupId);
            const name = getGroup(db, b.groupId)?.name;
            if (name !== undefined) view.paused.push(name);
            view.reverted++;
            continue;
          }
          const provider = this.#byId(e.provider as AccountProviderId);
          if (!provider) throw new Error(`${e.provider} is not logged in`);
          if (e.op === "add" || e.op === "remove") {
            const p = e.payload as AddPayload;
            if (e.op === "add") {
              // The add appended a row; when the item now appears more than once, remove only that last row.
              const rows = playlistItemRows(db, p.playlistId).filter(
                (r) => r.externalId === p.externalId,
              );
              const last = rows.at(-1);
              // Without row ids the provider removes every row of the item, the user's own copy included.
              if (rows.length > 1 && !last?.itemId)
                throw new Error(
                  "the track is in the playlist more than once; remove the added copy by hand",
                );
              await provider.playlistRemove(e.target, [
                rows.length > 1 && last?.itemId
                  ? { id: p.externalId, itemId: last.itemId }
                  : { id: p.externalId },
              ]);
            } else await provider.playlistAdd(e.target, [p.externalId]);
            touched.set(p.playlistId, provider);
          } else {
            const p = e.payload as LikePayload;
            const on = e.op === "unlike";
            await provider.setLiked([p.externalId], on);
            if (on)
              db.query(
                "INSERT OR IGNORE INTO likes (track_id, provider, liked_at) VALUES (?, ?, ?)",
              ).run(p.trackId, p.service, this.#now());
            else
              db.query("DELETE FROM likes WHERE track_id = ? AND provider = ?").run(
                p.trackId,
                p.service,
              );
          }
          const reverse = { add: "remove", remove: "add", like: "unlike", unlike: "like" } as const;
          journal(
            db,
            {
              runId: undoId,
              op: reverse[e.op],
              provider: e.provider,
              target: e.target,
              payload: e.payload,
            },
            this.#now(),
          );
          view.reverted++;
        } catch (err) {
          log.warn("undo step failed", { op: e.op, target: e.target, error: err });
          view.failed.push({ op: `${e.op} ${e.target}`, error: (err as Error).message });
        }
      }
      for (const [playlistId, provider] of touched) {
        const row = getPlaylist(db, playlistId);
        if (row) await puller.refreshPlaylist(provider, row).catch(() => false);
      }
      markUndone(db, runId, this.#now());
      return view;
    });
  }

  #byId(id: AccountProviderId): AccountProvider | null {
    const service = SERVICE_OF[id] as AccountService;
    const p = this.#d.provider(service);
    // The run may have used another provider of the same service (spotify-web vs spotify-api); either can undo it.
    return p ?? null;
  }
}
