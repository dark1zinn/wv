import type { Database } from "bun:sqlite";
import type { AccountProviderId, ProviderPlaylist, ServiceId } from "../../providers/types.ts";

/**
 * Provider playlists and likes as pulled from accounts (PLAN §7.2, §7.3, §14). Rows are keyed by service, so Spotify
 * read through spotify-web or spotify-api lands in the same rows. Synchronous; callers own transactions.
 */

export type AccountService = Exclude<ServiceId, "local">;

export interface PlaylistRow {
  id: number;
  service: AccountService;
  externalId: string;
  name: string;
  description: string | null;
  owner: string | null;
  writable: boolean;
  /** As the provider reports it. */
  trackCount: number | null;
  /** Items stored locally (differs from trackCount while unsynced or when items were skipped). */
  itemCount: number;
  snapshot: string | null;
  artUrl: string | null;
  /** Epoch ms of the last successful item fetch, null when the items were never fetched. */
  syncedAt: number | null;
  /** Open sync issues about this playlist. */
  issues: number;
}

export interface PlaylistItemInput {
  trackId: number;
  /** The provider's id of the track in this row. */
  externalId: string;
  itemId: string | null;
  addedAt: number | null;
}

export interface PlaylistItemRow extends PlaylistItemInput {
  position: number;
  /**
   * When wv first saw this row (epoch ms): carried over from the previous fetch for an item already there, else the
   * fetch time. Stands in for `addedAt` where the provider has none (YouTube Music), so a re-add after a sync shows.
   */
  seenAt: number | null;
}

export interface LikeInput {
  trackId: number;
  likedAt: number;
}

export interface LikedRow {
  trackId: number;
  /** Newest like across services. */
  likedAt: number;
  services: AccountService[];
}

interface PlaylistDbRow {
  id: number;
  provider: AccountService;
  external_id: string;
  name: string;
  description: string | null;
  owner: string | null;
  writable: number | null;
  track_count: number | null;
  item_count: number;
  snapshot: string | null;
  art_url: string | null;
  synced_at: number | null;
  issue_count: number;
}

const PLAYLIST_COLS = `p.id, p.provider, p.external_id, p.name, p.description, p.owner, p.writable, p.track_count,
  (SELECT count(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS item_count, p.snapshot, p.art_url, p.synced_at,
  (SELECT count(*) FROM sync_issues s WHERE s.resolved_at IS NULL AND s.playlist_id = p.id) AS issue_count`;

function toRow(r: PlaylistDbRow): PlaylistRow {
  return {
    id: r.id,
    service: r.provider,
    externalId: r.external_id,
    name: r.name,
    description: r.description,
    owner: r.owner,
    writable: r.writable === 1,
    trackCount: r.track_count,
    itemCount: r.item_count,
    snapshot: r.snapshot,
    artUrl: r.art_url,
    syncedAt: r.synced_at,
    issues: r.issue_count,
  };
}

function prepareAll(db: Database) {
  return {
    upsert: db.prepare<
      { id: number },
      [
        {
          service: string;
          externalId: string;
          name: string;
          description: string | null;
          owner: string | null;
          writable: number;
          trackCount: number | null;
          artUrl: string | null;
          pos: number;
          seenBy: string;
        },
      ]
    >(
      `INSERT INTO playlists (provider, external_id, name, description, owner, writable, track_count, art_url, lib_pos,
         seen_by)
       VALUES ($service, $externalId, $name, $description, $owner, $writable, $trackCount, $artUrl, $pos, $seenBy)
       ON CONFLICT(provider, external_id) DO UPDATE SET name = excluded.name, description = excluded.description,
         owner = excluded.owner, writable = excluded.writable,
         track_count = coalesce(excluded.track_count, track_count), art_url = excluded.art_url,
         lib_pos = excluded.lib_pos, seen_by = excluded.seen_by
       RETURNING id`,
    ),
    byService: db.prepare<PlaylistDbRow, [{ service: string }]>(
      `SELECT ${PLAYLIST_COLS} FROM playlists p WHERE p.provider = $service ORDER BY p.lib_pos, p.id`,
    ),
    all: db.prepare<PlaylistDbRow, []>(
      `SELECT ${PLAYLIST_COLS} FROM playlists p WHERE p.provider <> 'local'
       ORDER BY p.provider, p.lib_pos, p.id`,
    ),
    byId: db.prepare<PlaylistDbRow, [{ id: number }]>(
      `SELECT ${PLAYLIST_COLS} FROM playlists p WHERE p.id = $id`,
    ),
    deleteItems: db.prepare<unknown, [{ id: number }]>(
      "DELETE FROM playlist_items WHERE playlist_id = $id",
    ),
    insertItem: db.prepare<
      unknown,
      [
        {
          id: number;
          pos: number;
          trackId: number;
          externalId: string;
          itemId: string | null;
          addedAt: number | null;
          seenAt: number;
        },
      ]
    >(
      `INSERT INTO playlist_items (playlist_id, position, track_id, external_id, provider_item_id, added_at, seen_at)
       VALUES ($id, $pos, $trackId, $externalId, $itemId, $addedAt, $seenAt)`,
    ),
    itemRows: db.prepare<
      {
        position: number;
        track_id: number;
        external_id: string | null;
        provider_item_id: string | null;
        added_at: number | null;
        seen_at: number | null;
      },
      [{ id: number }]
    >(
      `SELECT position, track_id, external_id, provider_item_id, added_at, seen_at FROM playlist_items
       WHERE playlist_id = $id ORDER BY position`,
    ),
    markSynced: db.prepare<unknown, [{ id: number; snapshot: string | null; at: number }]>(
      "UPDATE playlists SET snapshot = $snapshot, synced_at = $at WHERE id = $id",
    ),
    itemTrackIds: db.prepare<{ track_id: number }, [{ id: number }]>(
      "SELECT track_id FROM playlist_items WHERE playlist_id = $id ORDER BY position",
    ),
    itemPage: db.prepare<
      { track_id: number; added_at: number | null },
      [{ id: number; limit: number; offset: number }]
    >(
      `SELECT track_id, added_at FROM playlist_items WHERE playlist_id = $id ORDER BY position
       LIMIT $limit OFFSET $offset`,
    ),
    deleteLikes: db.prepare<unknown, [{ service: string }]>(
      "DELETE FROM likes WHERE provider = $service",
    ),
    insertLike: db.prepare<unknown, [{ trackId: number; service: string; likedAt: number }]>(
      // Two provider items can share a canonical track; the first (newest) like wins.
      "INSERT OR IGNORE INTO likes (track_id, provider, liked_at) VALUES ($trackId, $service, $likedAt)",
    ),
    likedPage: db.prepare<
      { track_id: number; liked_at: number; services: string },
      [{ service: string | null; limit: number; offset: number }]
    >(
      `SELECT track_id, max(liked_at) AS liked_at, group_concat(provider) AS services FROM likes
       WHERE $service IS NULL OR provider = $service
       GROUP BY track_id ORDER BY max(liked_at) DESC, track_id LIMIT $limit OFFSET $offset`,
    ),
    likedCount: db.prepare<{ n: number }, [{ service: string | null }]>(
      "SELECT count(DISTINCT track_id) AS n FROM likes WHERE $service IS NULL OR provider = $service",
    ),
    likedIds: db.prepare<{ track_id: number }, [{ service: string | null }]>(
      `SELECT track_id FROM likes WHERE $service IS NULL OR provider = $service
       GROUP BY track_id ORDER BY max(liked_at) DESC, track_id`,
    ),
  };
}

type Stmts = ReturnType<typeof prepareAll>;
const cache = new WeakMap<Database, Stmts>();

function stmts(db: Database): Stmts {
  let s = cache.get(db);
  if (!s) {
    s = prepareAll(db);
    cache.set(db, s);
  }
  return s;
}

/**
 * Store an account's playlist list as `provider` sees it, in library order, and drop the playlists that left it
 * (their items go with them). Only rows this provider listed last are dropped: another provider of the same service
 * may see playlists this one can't (spotify-api hides Spotify-owned ones). Returns the service's stored rows,
 * including the snapshot/sync state from before this call.
 */
export function replacePlaylists(
  db: Database,
  service: AccountService,
  provider: AccountProviderId,
  playlists: ProviderPlaylist[],
): PlaylistRow[] {
  const s = stmts(db);
  return db.transaction(() => {
    const keep: string[] = [];
    playlists.forEach((p, pos) => {
      s.upsert.get({
        service,
        externalId: p.id,
        name: p.name,
        description: p.description ?? null,
        owner: p.owner?.name ?? null,
        writable: p.writable ? 1 : 0,
        trackCount: p.trackCount ?? null,
        artUrl: p.artUrl ?? null,
        pos,
        seenBy: provider,
      });
      keep.push(p.id);
    });
    db.query(
      `DELETE FROM playlists WHERE provider = ? AND (seen_by = ? OR seen_by IS NULL)
         AND external_id NOT IN (SELECT value FROM json_each(?))`,
    ).run(service, provider, JSON.stringify(keep));
    return s.byService.all({ service }).map(toRow);
  })();
}

/** Replace a playlist's items in playlist order and record the snapshot they came from. */
export function replacePlaylistItems(
  db: Database,
  playlistId: number,
  items: PlaylistItemInput[],
  snapshot: string | null,
  now: number,
): void {
  const s = stmts(db);
  db.transaction(() => {
    // Rows already there keep when they were first seen, occurrence by occurrence.
    const seen = new Map<string, number[]>();
    for (const r of s.itemRows.all({ id: playlistId })) {
      if (r.external_id === null || r.seen_at === null) continue;
      const list = seen.get(r.external_id);
      if (list) list.push(r.seen_at);
      else seen.set(r.external_id, [r.seen_at]);
    }
    s.deleteItems.run({ id: playlistId });
    items.forEach((it, pos) =>
      s.insertItem.run({
        id: playlistId,
        pos,
        trackId: it.trackId,
        externalId: it.externalId,
        itemId: it.itemId,
        addedAt: it.addedAt,
        seenAt: seen.get(it.externalId)?.shift() ?? now,
      }),
    );
    s.markSynced.run({ id: playlistId, snapshot, at: now });
  })();
}

/** Replace every like of a service. */
export function replaceLikes(db: Database, service: AccountService, likes: LikeInput[]): void {
  const s = stmts(db);
  db.transaction(() => {
    s.deleteLikes.run({ service });
    for (const l of likes) s.insertLike.run({ trackId: l.trackId, service, likedAt: l.likedAt });
  })();
}

/** Remove everything pulled from a service (on logout). Canonical tracks and their links stay. */
export function forgetService(db: Database, service: AccountService): void {
  db.transaction(() => {
    stmts(db).deleteLikes.run({ service });
    db.query("DELETE FROM playlists WHERE provider = ?").run(service);
  })();
}

export function listPlaylists(db: Database, service?: AccountService): PlaylistRow[] {
  const s = stmts(db);
  return (service ? s.byService.all({ service }) : s.all.all()).map(toRow);
}

export function getPlaylist(db: Database, id: number): PlaylistRow | null {
  const r = stmts(db).byId.get({ id });
  return r ? toRow(r) : null;
}

/** Every stored row of a playlist, in playlist order. */
export function playlistItemRows(db: Database, id: number): PlaylistItemRow[] {
  return stmts(db)
    .itemRows.all({ id })
    .map((r) => ({
      position: r.position,
      trackId: r.track_id,
      externalId: r.external_id ?? "",
      itemId: r.provider_item_id,
      addedAt: r.added_at,
      seenAt: r.seen_at,
    }));
}

export function playlistTrackIds(db: Database, id: number): number[] {
  return stmts(db)
    .itemTrackIds.all({ id })
    .map((r) => r.track_id);
}

export function playlistItemPage(
  db: Database,
  id: number,
  offset: number,
  limit: number,
): { trackId: number; addedAt: number | null }[] {
  return stmts(db)
    .itemPage.all({ id, offset, limit })
    .map((r) => ({ trackId: r.track_id, addedAt: r.added_at }));
}

/** The liked union (PLAN §7.2), newest first; `service` narrows it to one account. */
export function likedPage(
  db: Database,
  service: AccountService | null,
  offset: number,
  limit: number,
): { rows: LikedRow[]; total: number } {
  const s = stmts(db);
  const rows = s.likedPage.all({ service, offset, limit }).map((r) => ({
    trackId: r.track_id,
    likedAt: r.liked_at,
    services: r.services.split(",") as AccountService[],
  }));
  return { rows, total: s.likedCount.get({ service })?.n ?? 0 };
}

export function likedTrackIds(db: Database, service: AccountService | null): number[] {
  return stmts(db)
    .likedIds.all({ service })
    .map((r) => r.track_id);
}
