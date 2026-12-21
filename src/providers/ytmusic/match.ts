/** YouTube Music candidate generation for a canonical track (PLAN §10). */

import { type MatchTarget, rankCandidates, type ScoredCandidate } from "../../core/match/score.ts";
import { normTitle, splitArtists } from "../../core/text/normalize.ts";
import type { ProviderTrack } from "../types.ts";
import type { YtMusicClient } from "./client.ts";

const SONGS_LIMIT = 5;
const VIDEOS_LIMIT = 3;
/** Below this best score the video search runs too. */
const VIDEO_FALLBACK_BELOW = 0.8;

/** Search query for a target: primary artist and its title without bracketed noise or feat. credits. */
export function candidateQuery(target: MatchTarget): string {
  const primary = target.artists.length > 0 ? (splitArtists(target.artists[0]!)[0] ?? "") : "";
  return `${primary} ${normTitle(target.title)}`.trim();
}

/**
 * ISRC search (when known) and the songs search run together; the videos search only when the best candidate so far
 * scores below 0.8. Results are deduplicated by video id (first occurrence wins) and ranked; rejected ones dropped.
 */
export async function findCandidates(
  client: YtMusicClient,
  target: MatchTarget,
): Promise<ScoredCandidate[]> {
  const query = candidateQuery(target);
  const isrc = target.isrc?.trim();
  const [byIsrc, songs] = await Promise.all([
    isrc ? client.searchTracks(isrc, "song", SONGS_LIMIT) : Promise.resolve([]),
    client.searchTracks(query, "song", SONGS_LIMIT),
  ]);
  const seen = new Set<string>();
  const pool: ProviderTrack[] = [];
  const add = (tracks: ProviderTrack[]): void => {
    for (const t of tracks) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      pool.push(t);
    }
  };
  add(byIsrc);
  add(songs);
  let ranked = rankCandidates(target, pool);
  if ((ranked[0]?.score ?? 0) < VIDEO_FALLBACK_BELOW) {
    add(await client.searchTracks(query, "video", VIDEOS_LIMIT));
    ranked = rankCandidates(target, pool);
  }
  return ranked;
}
