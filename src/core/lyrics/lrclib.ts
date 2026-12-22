import * as v from "valibot";
import { VERSION } from "../version.ts";

/** LRCLIB client (PLAN §21 steps 2–3): exact `/api/get` first, then the closest `/api/search` hit within ±2 s. */

export interface LyricsQuery {
  title: string;
  /** Artist credit as LRCLIB knows it; callers join multiple artists. */
  artist: string;
  album: string | null;
  durationMs: number;
}

/** Both texts null means "known: no lyrics" (an instrumental), as opposed to `null` from `fetchLyrics` (not found). */
export interface FoundLyrics {
  synced: string | null;
  plain: string | null;
  source: LyricsSource;
}

/** Where cached lyrics came from (PLAN §21): LRCLIB, or YouTube Music's plain lyrics when LRCLIB has none. */
export type LyricsSource = "lrclib" | "ytmusic";

export interface LrclibOptions {
  fetch?: typeof fetch;
  /** Normally {@link LRCLIB_USER_AGENT}; LRCLIB asks every client to identify itself. */
  userAgent: string;
  signal?: AbortSignal;
  baseUrl?: string;
}

export const LRCLIB_BASE_URL = "https://lrclib.net";
export const LRCLIB_USER_AGENT = `wv/${VERSION} (+https://github.com/dark1zinn/wv)`;

/** How far a search hit's duration may drift from ours and still count as the same recording. */
const DURATION_TOLERANCE_S = 2;
const FETCH_TIMEOUT_MS = 15_000;

// Live records carry more fields (id, trackName, hasWordSync, …) and `duration` can be null.
const Entry = v.looseObject({
  duration: v.nullish(v.number()),
  instrumental: v.optional(v.boolean(), false),
  plainLyrics: v.nullish(v.string()),
  syncedLyrics: v.nullish(v.string()),
});
type LrclibRecord = v.InferOutput<typeof Entry>;
const SearchResult = v.array(Entry);

/**
 * Lyrics for `q`, or null when LRCLIB has nothing matching. Network errors and non-404 HTTP errors throw so the
 * caller can tell "try again later" from "not found" (the latter is negatively cached).
 */
export async function fetchLyrics(q: LyricsQuery, o: LrclibOptions): Promise<FoundLyrics | null> {
  const get = await request(o, "/api/get", {
    track_name: q.title,
    artist_name: q.artist,
    // LRCLIB accepts a missing album; sending "" would make it match nothing.
    album_name: q.album ?? undefined,
    duration: String(Math.round(q.durationMs / 1000)),
  });
  const exact = get === null ? null : v.parse(Entry, get);
  if (exact && (exact.instrumental || nonEmpty(exact.syncedLyrics))) return toFound(exact);

  // An exact hit with only plain text: another upload of the same recording may be synced (§21 prefers synced).
  const search = await request(o, "/api/search", { track_name: q.title, artist_name: q.artist });
  const best = search === null ? null : pickClosest(v.parse(SearchResult, search), q.durationMs);
  if (exact && !(best && nonEmpty(best.syncedLyrics))) return toFound(exact);
  return best ? toFound(best) : null;
}

/**
 * Closest duration within tolerance, preferring synced over plain-only over instrumental, so a stray instrumental
 * upload of a song with lyrics doesn't hide them. Records with no lyrics and no instrumental flag are useless.
 */
function pickClosest(records: LrclibRecord[], durationMs: number): LrclibRecord | null {
  const want = durationMs / 1000;
  let best: LrclibRecord | null = null;
  let bestRank = 3;
  let bestDelta = Infinity;
  for (const r of records) {
    if (r.duration == null) continue;
    const delta = Math.abs(r.duration - want);
    if (delta > DURATION_TOLERANCE_S) continue;
    const k = r.instrumental ? 2 : nonEmpty(r.syncedLyrics) ? 0 : nonEmpty(r.plainLyrics) ? 1 : 3;
    if (k < bestRank || (k === bestRank && delta < bestDelta)) {
      best = r;
      bestRank = k;
      bestDelta = delta;
    }
  }
  return best;
}

function toFound(r: LrclibRecord): FoundLyrics {
  if (r.instrumental) return { synced: null, plain: null, source: "lrclib" };
  return {
    synced: nonEmpty(r.syncedLyrics) ? r.syncedLyrics : null,
    plain: nonEmpty(r.plainLyrics) ? r.plainLyrics : null,
    source: "lrclib",
  };
}

function nonEmpty(s: string | null | undefined): s is string {
  return s != null && s.trim() !== "";
}

/** Parsed JSON body, or null on 404. */
async function request(
  o: LrclibOptions,
  path: string,
  params: Record<string, string | undefined>,
): Promise<unknown> {
  const url = new URL(path, o.baseUrl ?? LRCLIB_BASE_URL);
  for (const [k, val] of Object.entries(params))
    if (val !== undefined) url.searchParams.set(k, val);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await (o.fetch ?? fetch)(url, {
    headers: { "User-Agent": o.userAgent, Accept: "application/json" },
    signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
  });
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`lrclib ${path}: HTTP ${res.status}`);
  }
  return res.json();
}
