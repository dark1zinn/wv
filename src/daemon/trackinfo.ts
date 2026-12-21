import type { Database } from "bun:sqlite";
import { getTracks, type TrackView, trackBadges } from "../db/repo/library.ts";
import type { TrackInfo } from "../ipc/protocol.ts";
import type { Resolution } from "./resolve.ts";

/** TrackInfo for clients: catalog metadata plus the badges every track list shows (PLAN §17.2). */

/**
 * TrackInfo of each track, badges read in one query. `res` is how the track actually plays, for a one-track batch
 * of the loaded track: it decides `source`, `flagged` and `confidence`.
 */
export function trackInfos(
  db: Database,
  tracks: TrackView[],
  res?: Resolution | null,
): TrackInfo[] {
  const badges = trackBadges(
    db,
    tracks.map((t) => t.id),
  );
  return tracks.map((t) => {
    const b = badges.get(t.id);
    const source = res?.source ?? (t.path ? "local" : "ytmusic");
    return {
      id: t.id,
      title: t.title,
      artists: t.artists,
      album: t.album,
      year: t.year,
      durationMs: t.durationMs,
      source,
      path: t.path,
      ...(res?.flagged ? { flagged: true } : {}),
      services: b?.services ?? [],
      local: b?.local ?? t.path !== null,
      liked: b?.liked ?? [],
      // What plays wins over the stored link: a file has no match confidence.
      confidence: res ? res.confidence : source === "local" ? null : (b?.matchConfidence ?? null),
    };
  });
}

export function trackInfo(db: Database, t: TrackView, res?: Resolution | null): TrackInfo {
  return trackInfos(db, [t], res)[0]!;
}

/** TrackInfo by id for the given ids (unknown ids left out). */
export function trackInfoMap(db: Database, ids: number[]): Map<number, TrackInfo> {
  return new Map(trackInfos(db, getTracks(db, [...new Set(ids)])).map((t) => [t.id, t]));
}
