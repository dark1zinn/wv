import type { Database } from "bun:sqlite";
import { listGroups, setGroupBase } from "./groups.ts";
import { copyTrack, deleteTrack } from "./library.ts";
import type { AccountService } from "./playlists.ts";

/**
 * Manual corrections of the canonical model (PLAN §7.1: `wv link`, `wv unlink`, Fix match). Links they touch become
 * `manual` and are never changed automatically afterwards. Each runs in one transaction.
 */

/** Pin a service item to a canonical track, moving the link if it pointed elsewhere. */
export function pinLink(
  db: Database,
  trackId: number,
  service: AccountService,
  externalId: string,
  now: number,
): void {
  db.query(
    `INSERT INTO track_links (track_id, provider, external_id, kind, method, confidence, pinned, updated_at)
     VALUES (?1, ?2, ?3, NULL, 'manual', 1, 1, ?4)
     ON CONFLICT (provider, external_id) DO UPDATE SET track_id = excluded.track_id, method = 'manual',
       confidence = 1, pinned = 1, updated_at = excluded.updated_at`,
  ).run(trackId, service, externalId, now);
}

/** Rewrite a track id inside every group's base snapshot. */
function rewriteBases(db: Database, from: number, to: number | null) {
  for (const g of listGroups(db)) {
    if (!g.base?.includes(from)) continue;
    const next = g.base.flatMap((id) => (id === from ? (to === null ? [] : [to]) : [id]));
    setGroupBase(db, g.id, [...new Set(next)], g.baseAt ?? 0);
  }
}

/**
 * `drop` is the same song as `keep`: move its links, likes, playlist rows, files, queue entries, plays and issues to
 * `keep`, then delete it. A user's merge (`manual`, the default) makes every link of the track manual so nothing
 * automatic undoes it; the sync's own merges (two copies of one song found while linking) keep link methods.
 */
export function mergeTracks(
  db: Database,
  keep: number,
  drop: number,
  opts: { manual?: boolean } = {},
): void {
  if (keep === drop) return;
  db.transaction(() => {
    db.query("UPDATE track_links SET track_id = ?1 WHERE track_id = ?2").run(keep, drop);
    if (opts.manual ?? true)
      db.query("UPDATE track_links SET method = 'manual', confidence = 1 WHERE track_id = ?").run(
        keep,
      );
    db.query("UPDATE OR IGNORE likes SET track_id = ?1 WHERE track_id = ?2").run(keep, drop);
    db.query("DELETE FROM likes WHERE track_id = ?").run(drop);
    for (const table of [
      "playlist_items",
      "local_files",
      "queue",
      "plays",
      "downloads",
      "sync_issues",
    ]) {
      db.query(`UPDATE ${table} SET track_id = ?1 WHERE track_id = ?2`).run(keep, drop);
    }
    db.query("UPDATE OR IGNORE lyrics SET track_id = ?1 WHERE track_id = ?2").run(keep, drop);
    db.query("DELETE FROM lyrics WHERE track_id = ?").run(drop);
    db.query("DELETE FROM match_candidates WHERE track_id = ?").run(drop);
    rewriteBases(db, drop, keep);
    deleteTrack(db, drop);
  })();
}

/**
 * The service's items linked to `trackId` aren't that song: give them their own canonical track (a copy of the
 * metadata), with their likes and playlist rows on that service. Returns the new track id, or null when the track
 * has no link on the service.
 */
export function splitTrack(
  db: Database,
  trackId: number,
  service: AccountService,
  now: number,
): number | null {
  return db.transaction(() => {
    const has = db
      .query<{ n: number }, [number, string]>(
        "SELECT count(*) AS n FROM track_links WHERE track_id = ? AND provider = ?",
      )
      .get(trackId, service);
    if (!has?.n) return null;
    const fresh = copyTrack(db, trackId, now);
    if (fresh === null) return null;
    db.query(
      `UPDATE track_links SET track_id = ?1, method = 'manual', confidence = 1, pinned = 1
       WHERE track_id = ?2 AND provider = ?3`,
    ).run(fresh, trackId, service);
    db.query("UPDATE likes SET track_id = ?1 WHERE track_id = ?2 AND provider = ?3").run(
      fresh,
      trackId,
      service,
    );
    db.query(
      `UPDATE playlist_items SET track_id = ?1 WHERE track_id = ?2
       AND playlist_id IN (SELECT id FROM playlists WHERE provider = ?3)`,
    ).run(fresh, trackId, service);
    db.query("DELETE FROM match_candidates WHERE track_id = ? AND provider = ?").run(
      trackId,
      service,
    );
    return fresh;
  })();
}
