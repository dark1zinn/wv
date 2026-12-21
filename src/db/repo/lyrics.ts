import type { Database } from "bun:sqlite";
import type { FoundLyrics } from "../../core/lyrics/lrclib.ts";

/** The `lyrics` table: per-track lyrics cache (PLAN §21 step 1), including misses so we don't re-ask every play. */

export interface LyricsRow {
  synced: string | null;
  plain: string | null;
  /** Null for a miss (nothing found anywhere); a source with both texts null is a known instrumental. */
  source: string | null;
  /** User's sync correction; survives refetches. */
  offsetMs: number;
  fetchedAt: number;
}

/** A miss is retried after this long, in case someone has uploaded lyrics since. */
export const LYRICS_MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function getLyrics(db: Database, trackId: number): LyricsRow | null {
  return (
    db
      .query<LyricsRow, [number]>(
        `SELECT synced, plain, source, coalesce(offset_ms, 0) AS offsetMs, coalesce(fetched_at, 0) AS fetchedAt
         FROM lyrics WHERE track_id = ?`,
      )
      .get(trackId) ?? null
  );
}

/** Stores a fetch result; `null` records a miss (negative cache). Leaves `offset_ms` alone on refetch. */
export function putLyrics(
  db: Database,
  trackId: number,
  found: FoundLyrics | null,
  now: number,
): void {
  db.query(
    `INSERT INTO lyrics(track_id, synced, plain, source, fetched_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(track_id) DO UPDATE SET
       synced = excluded.synced, plain = excluded.plain, source = excluded.source, fetched_at = excluded.fetched_at`,
  ).run(trackId, found?.synced ?? null, found?.plain ?? null, found?.source ?? null, now);
}

/** Whether to (re)fetch: nothing cached yet, or a miss older than {@link LYRICS_MISS_TTL_MS}. Hits never expire. */
export function lyricsStale(row: LyricsRow | null, now: number): boolean {
  if (!row) return true;
  return row.source === null && now - row.fetchedAt > LYRICS_MISS_TTL_MS;
}
