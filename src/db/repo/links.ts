import type { Database } from "bun:sqlite";
import type { ProviderId } from "../../providers/types.ts";

/** Provider links, matcher candidates and the stream URL cache (PLAN §7.1, §10, §14). Synchronous. */

export type LinkMethod = "exact" | "isrc" | "matcher" | "manual";

export interface TrackLink {
  trackId: number;
  provider: ProviderId;
  externalId: string;
  kind: string | null;
  method: LinkMethod;
  confidence: number;
  pinned: boolean;
}

export interface StoredCandidate {
  externalId: string;
  score: number;
  rank: number;
  /** JSON-decoded `features`. */
  features: unknown;
}

export interface CachedStream {
  url: string;
  headers: Record<string, string>;
  expiresAt: number;
}

interface LinkRow {
  track_id: number;
  provider: ProviderId;
  external_id: string;
  kind: string | null;
  method: LinkMethod;
  confidence: number;
  pinned: number;
}

function prepareAll(db: Database) {
  return {
    linksForTrack: db.prepare<LinkRow, [{ track: number; provider: string }]>(
      `SELECT track_id, provider, external_id, kind, method, confidence, pinned FROM track_links
       WHERE track_id = $track AND provider = $provider
       ORDER BY pinned DESC, method = 'manual' DESC, confidence DESC, kind = 'song' DESC, updated_at DESC`,
    ),
    linkByExternal: db.prepare<LinkRow, [{ provider: string; ext: string }]>(
      `SELECT track_id, provider, external_id, kind, method, confidence, pinned FROM track_links
       WHERE provider = $provider AND external_id = $ext`,
    ),
    upsertLink: db.prepare<
      unknown,
      [
        {
          track: number;
          provider: string;
          ext: string;
          kind: string | null;
          method: LinkMethod;
          confidence: number;
          now: number;
        },
      ]
    >(
      // Manual and pinned links are never changed automatically (PLAN §7.1), and a guess (matcher) never moves an
      // exact or ISRC link to another track.
      `INSERT INTO track_links (track_id, provider, external_id, kind, method, confidence, updated_at)
       VALUES ($track, $provider, $ext, $kind, $method, $confidence, $now)
       ON CONFLICT (provider, external_id) DO UPDATE SET
         track_id = excluded.track_id, kind = coalesce(excluded.kind, kind), method = excluded.method,
         confidence = excluded.confidence, updated_at = excluded.updated_at
       WHERE method <> 'manual' AND pinned = 0
         AND (excluded.track_id = track_links.track_id OR track_links.method = 'matcher'
              OR excluded.method <> 'matcher')`,
    ),
    deleteLink: db.prepare<unknown, [{ provider: string; ext: string }]>(
      "DELETE FROM track_links WHERE provider = $provider AND external_id = $ext AND method <> 'manual' AND pinned = 0",
    ),
    clearCandidates: db.prepare<unknown, [{ track: number; provider: string }]>(
      "DELETE FROM match_candidates WHERE track_id = $track AND provider = $provider",
    ),
    insertCandidate: db.prepare<
      unknown,
      [
        {
          track: number;
          provider: string;
          ext: string;
          score: number;
          features: string;
          rank: number;
          now: number;
        },
      ]
    >(
      `INSERT OR REPLACE INTO match_candidates (track_id, provider, external_id, score, features, rank, created_at)
       VALUES ($track, $provider, $ext, $score, $features, $rank, $now)`,
    ),
    candidates: db.prepare<
      { external_id: string; score: number; rank: number; features: string | null },
      [{ track: number; provider: string }]
    >(
      `SELECT external_id, score, rank, features FROM match_candidates
       WHERE track_id = $track AND provider = $provider ORDER BY rank`,
    ),
    getStream: db.prepare<
      { url: string; headers: string | null; expires_at: number },
      [{ provider: string; ext: string; format: string }]
    >(
      `SELECT url, headers, expires_at FROM stream_cache
       WHERE provider = $provider AND external_id = $ext AND format = $format`,
    ),
    putStream: db.prepare<
      unknown,
      [
        {
          provider: string;
          ext: string;
          format: string;
          url: string;
          headers: string;
          expires: number;
        },
      ]
    >(
      `INSERT OR REPLACE INTO stream_cache (provider, external_id, format, url, headers, expires_at)
       VALUES ($provider, $ext, $format, $url, $headers, $expires)`,
    ),
    dropStream: db.prepare<unknown, [{ provider: string; ext: string }]>(
      "DELETE FROM stream_cache WHERE provider = $provider AND external_id = $ext",
    ),
    pruneStreams: db.prepare<unknown, [{ now: number }]>(
      "DELETE FROM stream_cache WHERE expires_at <= $now",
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

function toLink(r: LinkRow): TrackLink {
  return {
    trackId: r.track_id,
    provider: r.provider,
    externalId: r.external_id,
    kind: r.kind,
    method: r.method,
    confidence: r.confidence,
    pinned: r.pinned === 1,
  };
}

/** Best first: pinned, manual, then by confidence (songs before videos on ties). */
export function linksForTrack(db: Database, trackId: number, provider: ProviderId): TrackLink[] {
  return stmts(db).linksForTrack.all({ track: trackId, provider }).map(toLink);
}

export function linkByExternalId(
  db: Database,
  provider: ProviderId,
  externalId: string,
): TrackLink | null {
  const r = stmts(db).linkByExternal.get({ provider, ext: externalId });
  return r ? toLink(r) : null;
}

/** Insert or update a link; manual/pinned links are left alone. */
export function upsertLink(db: Database, l: Omit<TrackLink, "pinned">, now: number): void {
  stmts(db).upsertLink.run({
    track: l.trackId,
    provider: l.provider,
    ext: l.externalId,
    kind: l.kind,
    method: l.method,
    confidence: l.confidence,
    now,
  });
}

/** Drop an automatic link (e.g. the video turned out to be unplayable). */
export function deleteLink(db: Database, provider: ProviderId, externalId: string): void {
  stmts(db).deleteLink.run({ provider, ext: externalId });
}

/** Replace the stored matcher candidates of a track (rank 0 = best). */
export function saveCandidates(
  db: Database,
  trackId: number,
  provider: ProviderId,
  cands: { externalId: string; score: number; features: unknown }[],
  now: number,
): void {
  const s = stmts(db);
  db.transaction(() => {
    s.clearCandidates.run({ track: trackId, provider });
    cands.forEach((c, rank) => {
      s.insertCandidate.run({
        track: trackId,
        provider,
        ext: c.externalId,
        score: c.score,
        features: JSON.stringify(c.features),
        rank,
        now,
      });
    });
  })();
}

export function storedCandidates(
  db: Database,
  trackId: number,
  provider: ProviderId,
): StoredCandidate[] {
  return stmts(db)
    .candidates.all({ track: trackId, provider })
    .map((r) => {
      let features: unknown = null;
      try {
        features = r.features === null ? null : JSON.parse(r.features);
      } catch {
        // Unreadable features only lose the explanation.
      }
      return { externalId: r.external_id, score: r.score, rank: r.rank, features };
    });
}

export function getCachedStream(
  db: Database,
  provider: ProviderId,
  externalId: string,
  format: string,
): CachedStream | null {
  const r = stmts(db).getStream.get({ provider, ext: externalId, format });
  if (!r) return null;
  let headers: Record<string, string> = {};
  try {
    const parsed: unknown = r.headers === null ? {} : JSON.parse(r.headers);
    if (parsed && typeof parsed === "object") headers = parsed as Record<string, string>;
  } catch {
    // Treat unreadable headers as none.
  }
  return { url: r.url, headers, expiresAt: r.expires_at };
}

export function putCachedStream(
  db: Database,
  provider: ProviderId,
  externalId: string,
  format: string,
  s: CachedStream,
): void {
  stmts(db).putStream.run({
    provider,
    ext: externalId,
    format,
    url: s.url,
    headers: JSON.stringify(s.headers),
    expires: s.expiresAt,
  });
}

/** Forget every cached URL of an item (after a 403 or a failed load). */
export function dropCachedStream(db: Database, provider: ProviderId, externalId: string): void {
  stmts(db).dropStream.run({ provider, ext: externalId });
}

export function pruneCachedStreams(db: Database, now: number): void {
  stmts(db).pruneStreams.run({ now });
}
