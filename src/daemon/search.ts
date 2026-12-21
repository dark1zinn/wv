import type { Database } from "bun:sqlite";
import type { Logger } from "../core/log.ts";
import { normArtist, normalize, normTitle } from "../core/text/normalize.ts";
import { albumScore, artistScore, parseQuery, trackScore } from "../core/text/query.ts";
import { getTracks, type SearchHit, searchLocal } from "../db/repo/library.ts";
import { linkByExternalId } from "../db/repo/links.ts";
import type { HitTrack, SearchHitView } from "../ipc/protocol.ts";
import type { HitKind, ParsedParams } from "../ipc/schema.ts";
import type { ProviderTrack } from "../providers/types.ts";
import { formatRef } from "./catalog.ts";
import { trackInfoMap } from "./trackinfo.ts";
import type { YtMusicApi } from "./ytmusic.ts";

/**
 * `library.search` (PLAN §11, §16): the local catalog plus YouTube Music, merged into one ranking. Provider items that
 * are already in the catalog, or that are the same song as a local hit, are shown once (as the catalog item).
 */

const KIND_ORDER: Record<HitKind, number> = { track: 0, album: 1, artist: 2 };
/** Durations within this are the same recording for de-duplication. */
const SAME_DURATION_MS = 2000;

export interface SearchDeps {
  db: Database;
  log: Logger;
  /** null when YouTube Music is disabled. */
  ytmusic: YtMusicApi | null;
}

function label(artists: string[], title: string): string {
  return artists.length > 0 ? `${artists.join(", ")} — ${title}` : title;
}

function localView(h: SearchHit): SearchHitView {
  const t = h.track;
  const track: HitTrack | undefined = t && {
    title: t.title,
    artists: t.artists,
    album: t.album,
    year: t.year,
    durationMs: t.durationMs,
    source: t.path ? "local" : "ytmusic",
  };
  return {
    kind: h.kind,
    source: "local",
    id: h.id,
    label: h.label,
    score: h.score,
    ...(track ? { track } : {}),
  };
}

/** Identity of a song for de-duplication: normalized title + primary artist. */
function songKey(title: string, artist: string | undefined): string {
  return `${normTitle(title)}\u0000${normArtist(artist ?? "")}`;
}

export async function search(
  deps: SearchDeps,
  p: ParsedParams<"library.search">,
): Promise<SearchHitView[]> {
  const hits = await merged(deps, p);
  // Catalog track hits carry the full TrackInfo (badges, likes, the Spotify link the TUI filters by).
  const infos = trackInfoMap(
    deps.db,
    hits.flatMap((h) => (h.kind === "track" && h.id !== undefined ? [h.id] : [])),
  );
  return hits.map((h) => {
    const info = h.kind === "track" && h.id !== undefined ? infos.get(h.id) : undefined;
    return info ? { ...h, info } : h;
  });
}

async function merged(
  deps: SearchDeps,
  p: ParsedParams<"library.search">,
): Promise<SearchHitView[]> {
  const { db, log } = deps;
  const kinds: HitKind[] = p.types ?? ["track", "album", "artist"];
  const providers = p.providers ?? ["local", "ytmusic"];
  const query = parseQuery(p.q);
  if (!query) return [];

  const hits: SearchHitView[] = providers.includes("local")
    ? searchLocal(db, p.q, { kinds, limit: p.limit }).map(localView)
    : [];
  const yt = providers.includes("ytmusic") ? deps.ytmusic : null;
  if (!yt) return hits;

  let results: Awaited<ReturnType<YtMusicApi["search"]>>;
  try {
    results = await yt.search(p.q, kinds, p.limit);
  } catch (e) {
    // The local results still answer the query; an explicit YouTube-only search reports the failure.
    if (hits.length === 0 || !providers.includes("local")) throw e;
    log.warn("YouTube Music search failed; showing local results", { error: String(e) });
    return hits;
  }

  // Songs already in the results (local or an earlier provider hit) by identity, with their durations.
  const songs = new Map<string, number[]>();
  const seenIds = new Set<number>();
  const addSong = (title: string, artist: string | undefined, durationMs: number) => {
    const key = songKey(title, artist);
    const list = songs.get(key);
    if (list) list.push(durationMs);
    else songs.set(key, [durationMs]);
  };
  const isKnownSong = (t: ProviderTrack) =>
    songs
      .get(songKey(t.title, t.artists[0]?.name))
      ?.some((d) => Math.abs(d - t.durationMs) <= SAME_DURATION_MS) ?? false;
  for (const h of hits) {
    if (h.id !== undefined && h.kind === "track") seenIds.add(h.id);
    if (h.track) addSong(h.track.title, h.track.artists[0], h.track.durationMs);
  }

  for (const t of results.tracks) {
    const linked = linkByExternalId(db, "ytmusic", t.id);
    if (linked) {
      // Already in the catalog: show the catalog track (once).
      if (seenIds.has(linked.trackId)) continue;
      const ct = getTracks(db, [linked.trackId])[0];
      if (!ct) continue;
      seenIds.add(ct.id);
      addSong(ct.title, ct.artists[0], ct.durationMs);
      hits.push({
        kind: "track",
        source: "local",
        id: ct.id,
        label: label(ct.artists, ct.title),
        score: trackScore(query, ct.title, ct.artists),
        track: {
          title: ct.title,
          artists: ct.artists,
          album: ct.album,
          year: ct.year,
          durationMs: ct.durationMs,
          source: ct.path ? "local" : "ytmusic",
        },
      });
      continue;
    }
    if (isKnownSong(t)) continue;
    const artists = t.artists.map((a) => a.name);
    addSong(t.title, artists[0], t.durationMs);
    hits.push({
      kind: "track",
      source: "ytmusic",
      ref: formatRef({ provider: "ytmusic", kind: "track", id: t.id }),
      label: label(artists, t.title),
      score: trackScore(query, t.title, artists),
      track: {
        title: t.title,
        artists,
        album: t.album?.name ?? null,
        year: t.album?.year ?? null,
        durationMs: t.durationMs,
        source: "ytmusic",
      },
    });
  }

  const trackTitles = new Set(
    hits
      .filter((h) => h.kind === "track" && h.track)
      .map((h) => songKey(h.track!.title, h.track!.artists[0])),
  );
  const localAlbums = new Set(
    hits.filter((h) => h.kind === "album" && h.source === "local").map((h) => normalize(h.label)),
  );
  for (const a of results.albums) {
    const artist = a.artists[0]?.name ?? null;
    // A single is its title track; showing both would make every single-track query ambiguous.
    if (a.kind === "single" && trackTitles.has(songKey(a.title, artist ?? undefined))) continue;
    const text = artist ? `${artist} — ${a.title}` : a.title;
    if (localAlbums.has(normalize(text))) continue;
    hits.push({
      kind: "album",
      source: "ytmusic",
      ref: formatRef({ provider: "ytmusic", kind: "album", id: a.id }),
      label: text,
      score: albumScore(query, a.title, artist),
    });
  }

  const localArtists = new Set(
    hits.filter((h) => h.kind === "artist" && h.source === "local").map((h) => normArtist(h.label)),
  );
  for (const a of results.artists) {
    if (localArtists.has(normArtist(a.name))) continue;
    hits.push({
      kind: "artist",
      source: "ytmusic",
      ref: formatRef({ provider: "ytmusic", kind: "artist", id: a.id }),
      label: a.name,
      score: artistScore(query, a.name),
    });
  }

  // Stable sort: equal scores keep local hits first, then each provider's own order.
  return hits
    .map((h, i) => ({ h, i }))
    .sort(
      (a, b) => b.h.score - a.h.score || KIND_ORDER[a.h.kind] - KIND_ORDER[b.h.kind] || a.i - b.i,
    )
    .slice(0, p.limit)
    .map((x) => x.h);
}
