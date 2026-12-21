import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/log.ts";
import { kvGet, kvSet } from "../../db/repo/kv.ts";
import {
  type AccountService,
  type PlaylistRow,
  replaceLikes,
  replacePlaylistItems,
  replacePlaylists,
} from "../../db/repo/playlists.ts";
import type { Notifications, SyncServiceResult } from "../../ipc/protocol.ts";

/** One pull of every given provider. */
export interface PullResult {
  services: SyncServiceResult[];
  durationMs: number;
}
import type {
  AccountProvider,
  Page,
  ProviderPlaylist,
  ProviderTrack,
} from "../../providers/types.ts";
import { isAuthFailure, isProviderWideFailure } from "../auth/errors.ts";

/**
 * Pull account libraries into the database (PLAN §7.4, M3): every playlist in the account's library with its items,
 * and the liked tracks. Incremental: a playlist's items are only refetched when its snapshot changed; providers
 * without snapshots (YouTube Music) and the likes list are compared by item count plus the first page's ids.
 * Each provider item becomes a canonical track through the catalog (existing link → ISRC → matcher → new).
 */

/** A runaway cursor chain (provider bug) must not page forever. */
const MAX_PAGES = 2000;
/** Imports run in transactions of this many items, yielding between them so IPC and playback stay responsive. */
const IMPORT_CHUNK = 200;
/**
 * A count-plus-first-page signature misses changes further down a list (an old like removed and a new one added
 * elsewhere), so lists without a provider snapshot are refetched in full at least this often.
 */
const FULL_REFETCH_MS = 24 * 60 * 60 * 1000;
const KV_PREFIX = "sync.";

export type Emit = <T extends keyof Notifications>(topic: T, params: Notifications[T]) => void;

export interface PullOptions {
  db: Database;
  log: Logger;
  importTrack: (t: ProviderTrack) => number;
  emit: Emit;
  /** A provider's credentials died mid-pull. */
  onAuthError: (p: AccountProvider, e: Error) => void;
  now?: () => number;
}

/** kv keys holding a service's markers; removed on logout. */
export function syncKvPrefix(service: AccountService): string {
  return `${KV_PREFIX}${service}.`;
}

function signature(page: Page<{ track: ProviderTrack }>): string {
  return JSON.stringify([page.total ?? null, page.items.map((i) => i.track.id)]);
}

async function rest<T>(first: Page<T>, fetch: (cursor: string) => Promise<Page<T>>): Promise<T[]> {
  const out = [...first.items];
  const seen = new Set<string>();
  let next = first.next;
  for (let n = 1; next !== null; n++) {
    if (n >= MAX_PAGES || seen.has(next)) throw new Error("the provider's paging never ended");
    seen.add(next);
    const page = await fetch(next);
    out.push(...page.items);
    next = page.next;
  }
  return out;
}

export class LibraryPuller {
  readonly #o: PullOptions;
  readonly #now: () => number;
  #running: Promise<PullResult> | null = null;

  constructor(opts: PullOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
  }

  get running(): boolean {
    return this.#running !== null;
  }

  /** Epoch ms of the service's last successful pull, null when it never finished one. */
  syncedAt(service: AccountService): number | null {
    const v = kvGet(this.#o.db, `${syncKvPrefix(service)}at`);
    return v === null ? null : Number(v);
  }

  /** Pull every given provider (one per service). Concurrent calls share the run in progress. */
  pull(providers: AccountProvider[]): Promise<PullResult> {
    if (this.#running) return this.#running;
    const run = this.#pullAll(providers).finally(() => {
      this.#running = null;
    });
    this.#running = run;
    return run;
  }

  async #pullAll(providers: AccountProvider[]): Promise<PullResult> {
    const started = this.#now();
    const services: SyncServiceResult[] = [];
    for (const p of providers) services.push(await this.#pullOne(p));
    const changed = services.filter((s) => s.ok).map((s) => s.service);
    if (changed.length > 0) this.#o.emit("library.changed", { kind: "sync", services: changed });
    return { services, durationMs: this.#now() - started };
  }

  async #pullOne(p: AccountProvider): Promise<SyncServiceResult> {
    const { db, log, emit } = this.#o;
    const service = p.service;
    const result: SyncServiceResult = {
      service,
      provider: p.id,
      ok: false,
      playlists: 0,
      playlistsFetched: 0,
      likes: 0,
    };
    try {
      emit("sync.progress", { service, phase: "playlists", done: 0, total: null });
      const first = await p.myPlaylists();
      const lists = await rest(first, (c) => p.myPlaylists(c));
      const rows = replacePlaylists(db, service, p.id, lists);
      result.playlists = rows.length;
      const remote = new Map(lists.map((l) => [l.id, l]));
      let done = 0;
      for (const row of rows) {
        emit("sync.progress", { service, phase: "items", done: done++, total: rows.length });
        const l = remote.get(row.externalId);
        if (!l) continue;
        try {
          if (await this.#pullPlaylist(p, row, l)) result.playlistsFetched++;
        } catch (e) {
          if (isAuthFailure(e) || isProviderWideFailure(e)) throw e;
          // One broken or vanished playlist shouldn't stop the rest of the library.
          log.warn("playlist pull failed", { service, playlist: row.externalId, error: e });
        }
      }
      emit("sync.progress", { service, phase: "likes", done: 0, total: null });
      result.likes = await this.#pullLikes(p);
      kvSet(db, `${syncKvPrefix(service)}at`, String(this.#now()));
      result.ok = true;
      emit("sync.progress", { service, phase: "done", done: rows.length, total: rows.length });
      log.info("library pulled", {
        service,
        provider: p.id,
        playlists: result.playlists,
        fetched: result.playlistsFetched,
        likes: result.likes,
      });
    } catch (e) {
      result.error = e instanceof Error ? e.message : String(e);
      if (isAuthFailure(e)) this.#o.onAuthError(p, e);
      log.warn("library pull failed", { service, provider: p.id, error: e });
      emit("sync.progress", {
        service,
        phase: "failed",
        done: 0,
        total: null,
        message: result.error,
      });
    }
    return result;
  }

  /** Map items to canonical tracks in chunked transactions, yielding to the event loop between chunks. */
  async #importAll<T, R>(items: T[], map: (item: T, index: number) => R): Promise<R[]> {
    const { db } = this.#o;
    const out: R[] = [];
    for (let at = 0; at < items.length; at += IMPORT_CHUNK) {
      const chunk = items.slice(at, at + IMPORT_CHUNK);
      out.push(...db.transaction(() => chunk.map((it, i) => map(it, at + i)))());
      if (at + IMPORT_CHUNK < items.length) await Bun.sleep(0);
    }
    return out;
  }

  /**
   * Refetch one stored playlist's items now, whatever its snapshot says (after wv wrote to it). Returns false when
   * the provider no longer has it.
   */
  async refreshPlaylist(p: AccountProvider, row: PlaylistRow): Promise<boolean> {
    const remote = await p.playlist(row.externalId);
    if (!remote) return false;
    await this.#pullPlaylist(p, row, remote, true);
    return true;
  }

  /** Refetch a playlist's items when they changed (or `force`); true when it did. */
  async #pullPlaylist(
    p: AccountProvider,
    row: PlaylistRow,
    remote: ProviderPlaylist,
    force = false,
  ): Promise<boolean> {
    if (
      !force &&
      remote.snapshot !== undefined &&
      row.syncedAt !== null &&
      remote.snapshot === row.snapshot
    )
      return false;
    const first = await p.playlistItems(remote.id);
    // Without a provider snapshot, the item count plus the first page stands in for one.
    const snapshot = remote.snapshot ?? signature(first);
    const fresh = row.syncedAt !== null && this.#now() - row.syncedAt < FULL_REFETCH_MS;
    if (!force && fresh && snapshot === row.snapshot) return false;
    const items = await rest(first, (c) => p.playlistItems(remote.id, c));
    const { db, importTrack } = this.#o;
    const rowsIn = await this.#importAll(items, (it) => ({
      trackId: importTrack(it.track),
      externalId: it.track.id,
      itemId: it.itemId ?? null,
      addedAt: it.addedAt ?? null,
    }));
    replacePlaylistItems(db, row.id, rowsIn, snapshot, this.#now());
    return true;
  }

  async #pullLikes(p: AccountProvider): Promise<number> {
    const { db, importTrack } = this.#o;
    const key = `${syncKvPrefix(p.service)}liked`;
    const fullKey = `${syncKvPrefix(p.service)}liked_full_at`;
    const first = await p.likedTracks();
    const sig = signature(first);
    const now = this.#now();
    const fullAt = Number(kvGet(db, fullKey) ?? 0);
    if (kvGet(db, key) === sig && now - fullAt < FULL_REFETCH_MS) {
      return (
        db
          .query<{ n: number }, [string]>("SELECT count(*) AS n FROM likes WHERE provider = ?")
          .get(p.service)?.n ?? 0
      );
    }
    const items = await rest(first, (c) => p.likedTracks(c));
    // Providers without like times (YouTube Music) list newest first; descending fake times keep that order.
    const likes = await this.#importAll(items, (it, i) => ({
      trackId: importTrack(it.track),
      likedAt: it.likedAt ?? now - i,
    }));
    replaceLikes(db, p.service, likes);
    kvSet(db, key, sig);
    kvSet(db, fullKey, String(now));
    return items.length;
  }
}
