import type { Database } from "bun:sqlite";
import { normalize, normArtist, normTitle } from "../../core/text/normalize.ts";
import { albumScore, artistScore, parseQuery, trackScore } from "../../core/text/query.ts";
import type { ProviderTrack } from "../../providers/types.ts";

/** Local library queries and scan writes (PLAN §6.2, §14). Synchronous; callers own transactions. */

export interface TrackView {
  id: number;
  title: string;
  artists: string[];
  album: string | null;
  albumId: number | null;
  albumArtist: string | null;
  year: number | null;
  trackNo: number | null;
  discNo: number | null;
  durationMs: number;
  isrc: string | null;
  /** Preferred local file (owned first), null for tracks without one. */
  path: string | null;
  format: string | null;
  /** Bits per second. */
  bitrate: number | null;
}

export type HitKind = "track" | "album" | "artist";

export interface SearchHit {
  kind: HitKind;
  id: number;
  label: string;
  /** 0..1 */
  score: number;
  track?: TrackView;
}

export interface LibraryStats {
  tracks: number;
  albums: number;
  artists: number;
  files: number;
  totalDurationMs: number;
  totalBytes: number;
}

export interface ScannedFile {
  path: string;
  size: number;
  mtimeMs: number;
  quickHash: string;
  format: string | null;
  bitrate: number | null;
  durationMs: number;
  title: string;
  artists: string[];
  album: string | null;
  albumArtist: string | null;
  year: number | null;
  trackNo: number | null;
  discNo: number | null;
  isrc: string | null;
  rgTrackGain: number | null;
}

export interface LocalFileRow {
  id: number;
  trackId: number | null;
  path: string;
  size: number | null;
  mtime: number | null;
  quickHash: string | null;
}

/** Separates artist names in `group_concat`; can't occur in tags. */
const SEP = "\u001f";

interface TrackRow {
  id: number;
  title: string;
  artists: string | null;
  album: string | null;
  album_id: number | null;
  album_artist: string | null;
  year: number | null;
  track_no: number | null;
  disc_no: number | null;
  duration_ms: number;
  isrc: string | null;
  path: string | null;
  format: string | null;
  bitrate: number | null;
}

type Id = { id: number };

function prepareAll(db: Database) {
  return {
    artistByNorm: db.prepare<Id, [{ norm: string }]>(
      "SELECT id FROM artists WHERE norm = $norm ORDER BY id LIMIT 1",
    ),
    insertArtist: db.prepare<Id, [{ name: string; norm: string }]>(
      "INSERT INTO artists (name, norm) VALUES ($name, $norm) RETURNING id",
    ),
    albumByNorm: db.prepare<Id, [{ norm: string; artist: number | null }]>(
      "SELECT id FROM albums WHERE norm = $norm AND album_artist_id IS $artist ORDER BY id LIMIT 1",
    ),
    insertAlbum: db.prepare<
      Id,
      [
        {
          title: string;
          norm: string;
          year: number | null;
          artist: number | null;
        },
      ]
    >(
      "INSERT INTO albums (title, norm, year, album_artist_id) VALUES ($title, $norm, $year, $artist) RETURNING id",
    ),
    fillAlbumYear: db.prepare<unknown, [{ id: number; year: number }]>(
      "UPDATE albums SET year = $year WHERE id = $id AND year IS NULL",
    ),
    fillAlbumArt: db.prepare<unknown, [{ id: number; url: string }]>(
      "UPDATE albums SET art_url = $url WHERE id = $id AND art_url IS NULL",
    ),
    fileByPath: db.prepare<
      { id: number; track_id: number | null; owned: number },
      [{ path: string }]
    >("SELECT id, track_id, owned FROM local_files WHERE path = $path"),
    insertTrack: db.prepare<
      Id,
      [
        {
          title: string;
          norm: string;
          album: number | null;
          trackNo: number | null;
          discNo: number | null;
          duration: number;
          isrc: string | null;
          now: number;
        },
      ]
    >(
      `INSERT INTO tracks (title, norm, album_id, track_no, disc_no, duration_ms, isrc, created_at, updated_at)
       VALUES ($title, $norm, $album, $trackNo, $discNo, $duration, $isrc, $now, $now) RETURNING id`,
    ),
    updateTrack: db.prepare<
      unknown,
      [
        {
          id: number;
          title: string;
          norm: string;
          album: number | null;
          trackNo: number | null;
          discNo: number | null;
          duration: number;
          isrc: string | null;
          now: number;
        },
      ]
    >(
      `UPDATE tracks SET title = $title, norm = $norm, album_id = $album, track_no = $trackNo, disc_no = $discNo,
       duration_ms = $duration, isrc = coalesce($isrc, isrc), updated_at = $now WHERE id = $id`,
    ),
    clearTrackArtists: db.prepare<unknown, [Id]>("DELETE FROM track_artists WHERE track_id = $id"),
    insertTrackArtist: db.prepare<unknown, [{ track: number; artist: number; pos: number }]>(
      "INSERT INTO track_artists (track_id, artist_id, position) VALUES ($track, $artist, $pos)",
    ),
    ftsDelete: db.prepare<unknown, [Id]>("DELETE FROM tracks_fts WHERE rowid = $id"),
    ftsInsert: db.prepare<unknown, [{ id: number; title: string; artists: string; album: string }]>(
      "INSERT INTO tracks_fts (rowid, title, artists, album) VALUES ($id, $title, $artists, $album)",
    ),
    insertFile: db.prepare<unknown, [FileParams]>(
      `INSERT INTO local_files (track_id, path, format, bitrate, size, mtime, quick_hash, rg_track_gain)
       VALUES ($track, $path, $format, $bitrate, $size, $mtime, $hash, $gain)`,
    ),
    updateFile: db.prepare<unknown, [FileParams]>(
      `UPDATE local_files SET track_id = $track, format = $format, bitrate = $bitrate, size = $size,
       mtime = $mtime, quick_hash = $hash, rg_track_gain = $gain WHERE path = $path`,
    ),
    filesUnder: db.prepare<
      {
        id: number;
        track_id: number | null;
        path: string;
        size: number | null;
        mtime: number | null;
        quick_hash: string | null;
      },
      [{ prefix: string }]
    >(
      `SELECT id, track_id, path, size, mtime, quick_hash FROM local_files
       WHERE substr(path, 1, length($prefix)) = $prefix`,
    ),
    moveFile: db.prepare<
      unknown,
      [
        {
          id: number;
          path: string;
        },
      ]
    >("UPDATE local_files SET path = $path WHERE id = $id"),
    deleteFile: db.prepare<{ track_id: number | null }, [{ path: string }]>(
      "DELETE FROM local_files WHERE path = $path RETURNING track_id",
    ),
    trackReferenced: db.prepare<{ used: number }, [Id]>(
      `SELECT EXISTS (SELECT 1 FROM local_files WHERE track_id = $id)
           OR EXISTS (SELECT 1 FROM track_links WHERE track_id = $id)
           OR EXISTS (SELECT 1 FROM likes WHERE track_id = $id)
           OR EXISTS (SELECT 1 FROM playlist_items WHERE track_id = $id) AS used`,
    ),
    deleteTrack: db.prepare<unknown, [Id]>("DELETE FROM tracks WHERE id = $id"),
    pruneAlbums: db.prepare<unknown, []>(
      "DELETE FROM albums WHERE id NOT IN (SELECT album_id FROM tracks WHERE album_id IS NOT NULL)",
    ),
    pruneArtists: db.prepare<unknown, []>(
      `DELETE FROM artists WHERE id NOT IN (SELECT artist_id FROM track_artists WHERE artist_id IS NOT NULL)
       AND id NOT IN (SELECT album_artist_id FROM albums WHERE album_artist_id IS NOT NULL)`,
    ),
    tracks: db.prepare<TrackRow, [{ ids: string }]>(
      `SELECT t.id, t.title, t.album_id, al.title AS album, aa.name AS album_artist, al.year,
              t.track_no, t.disc_no, t.duration_ms, t.isrc, lf.path, lf.format, lf.bitrate,
              (SELECT group_concat(name, char(31)) FROM (
                 SELECT a.name FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                 WHERE ta.track_id = t.id ORDER BY ta.position)) AS artists
       FROM json_each($ids) j
       JOIN tracks t ON t.id = j.value
       LEFT JOIN albums al ON al.id = t.album_id
       LEFT JOIN artists aa ON aa.id = al.album_artist_id
       LEFT JOIN local_files lf ON lf.id = (
         SELECT id FROM local_files WHERE track_id = t.id ORDER BY owned DESC, id LIMIT 1)
       ORDER BY j.key`,
    ),
    ftsSearch: db.prepare<Id, [{ q: string; limit: number }]>(
      "SELECT rowid AS id FROM tracks_fts WHERE tracks_fts MATCH $q ORDER BY rank LIMIT $limit",
    ),
    ftsCount: db.prepare<{ n: number }, [{ q: string; cap: number }]>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM tracks_fts WHERE tracks_fts MATCH $q LIMIT $cap)",
    ),
    albumCandidates: db.prepare<
      {
        id: number;
        title: string;
        norm: string;
        artist: string | null;
        artist_norm: string | null;
      },
      [{ tok: string; limit: number }]
    >(
      // Albums and artists only count as "in the library" with local files: streamed tracks make partial albums.
      // CASE makes the cheap name test run first; with AND, SQLite runs the EXISTS for every album.
      `SELECT al.id, al.title, al.norm, ar.name AS artist, ar.norm AS artist_norm
       FROM albums al LEFT JOIN artists ar ON ar.id = al.album_artist_id
       WHERE CASE WHEN instr(al.norm, $tok) > 0 OR instr(ar.norm, $tok) > 0
         THEN EXISTS (SELECT 1 FROM tracks t JOIN local_files lf ON lf.track_id = t.id WHERE t.album_id = al.id)
         ELSE 0 END
       LIMIT $limit`,
    ),
    artistCandidates: db.prepare<
      { id: number; name: string; norm: string },
      [{ tok: string; limit: number }]
    >(
      `SELECT a.id, a.name, a.norm FROM artists a
       WHERE instr(a.norm, $tok) > 0
         AND (EXISTS (SELECT 1 FROM track_artists ta JOIN local_files lf ON lf.track_id = ta.track_id
                      WHERE ta.artist_id = a.id)
           OR EXISTS (SELECT 1 FROM albums al JOIN tracks t ON t.album_id = al.id
                      JOIN local_files lf ON lf.track_id = t.id WHERE al.album_artist_id = a.id))
       LIMIT $limit`,
    ),
    albumArtUrl: db.prepare<{ art_url: string | null }, [Id]>(
      "SELECT art_url FROM albums WHERE id = $id",
    ),
    albumTracks: db.prepare<Id, [Id]>(
      `SELECT id FROM tracks WHERE album_id = $id
       ORDER BY coalesce(disc_no, 1), track_no IS NULL, track_no, norm, id`,
    ),
    artistTracks: db.prepare<Id, [Id]>(
      `SELECT t.id FROM tracks t LEFT JOIN albums al ON al.id = t.album_id
       WHERE t.id IN (SELECT track_id FROM track_artists WHERE artist_id = $id)
          OR al.album_artist_id = $id
       ORDER BY al.id IS NULL, al.year IS NULL, al.year, al.norm, al.id,
                coalesce(t.disc_no, 1), t.track_no IS NULL, t.track_no, t.norm, t.id`,
    ),
    stats: db.prepare<LibraryStats, []>(
      `SELECT (SELECT count(*) FROM tracks) AS tracks,
              (SELECT count(*) FROM albums) AS albums,
              (SELECT count(*) FROM artists) AS artists,
              (SELECT count(*) FROM local_files) AS files,
              (SELECT coalesce(sum(duration_ms), 0) FROM tracks) AS totalDurationMs,
              (SELECT coalesce(sum(size), 0) FROM local_files) AS totalBytes`,
    ),
  };
}

type FileParams = {
  track: number;
  path: string;
  format: string | null;
  bitrate: number | null;
  size: number;
  mtime: number;
  hash: string;
  gain: number | null;
};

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

function toView(r: TrackRow): TrackView {
  return {
    id: r.id,
    title: r.title,
    artists: r.artists ? r.artists.split(SEP) : [],
    album: r.album,
    albumId: r.album_id,
    albumArtist: r.album_artist,
    year: r.year,
    trackNo: r.track_no,
    discNo: r.disc_no,
    durationMs: r.duration_ms,
    isrc: r.isrc,
    path: r.path,
    format: r.format,
    bitrate: r.bitrate,
  };
}

/** Tracks in the order of `ids`; unknown ids are dropped. */
export function getTracks(db: Database, ids: number[]): TrackView[] {
  if (ids.length === 0) return [];
  return stmts(db)
    .tracks.all({ ids: JSON.stringify(ids) })
    .map(toView);
}

/** The album's provider cover URL; null for unknown albums and albums without one. */
export function albumArtUrl(db: Database, albumId: number): string | null {
  return stmts(db).albumArtUrl.get({ id: albumId })?.art_url ?? null;
}

/** Ordered by disc, track number, title. */
export function albumTrackIds(db: Database, albumId: number): number[] {
  return stmts(db)
    .albumTracks.all({ id: albumId })
    .map((r) => r.id);
}

/** Tracks the artist performs on or is album artist of, ordered by album year, album, disc, track. */
export function artistTrackIds(db: Database, artistId: number): number[] {
  return stmts(db)
    .artistTracks.all({ id: artistId })
    .map((r) => r.id);
}

/** What a track list shows about each track beyond its metadata (the S/Y, ↓ and ♥ badges, ⚠ confidence). */
export interface TrackBadges {
  /** Services with a link, spotify before ytmusic. */
  services: ("spotify" | "ytmusic")[];
  /** Any local_files row. */
  local: boolean;
  /** Services it's liked on, spotify before ytmusic. */
  liked: ("spotify" | "ytmusic")[];
  /** The best YouTube Music link's confidence when the matcher made it; null otherwise or without one. */
  matchConfidence: number | null;
}

/** Badges of many tracks in one query; unknown ids are missing from the map. */
export function trackBadges(db: Database, ids: number[]): Map<number, TrackBadges> {
  const out = new Map<number, TrackBadges>();
  if (ids.length === 0) return out;
  const rows = db
    .query<
      {
        id: number;
        sp: number;
        yt: number;
        local: number;
        sp_like: number;
        yt_like: number;
        conf: number | null;
      },
      [string]
    >(
      // The best link is picked with the order linksForTrack uses (links.ts).
      `SELECT t.id,
         EXISTS (SELECT 1 FROM track_links WHERE track_id = t.id AND provider = 'spotify') AS sp,
         EXISTS (SELECT 1 FROM track_links WHERE track_id = t.id AND provider = 'ytmusic') AS yt,
         EXISTS (SELECT 1 FROM local_files WHERE track_id = t.id) AS local,
         EXISTS (SELECT 1 FROM likes WHERE track_id = t.id AND provider = 'spotify') AS sp_like,
         EXISTS (SELECT 1 FROM likes WHERE track_id = t.id AND provider = 'ytmusic') AS yt_like,
         (SELECT CASE WHEN method = 'matcher' THEN confidence END FROM track_links
          WHERE track_id = t.id AND provider = 'ytmusic'
          ORDER BY pinned DESC, method = 'manual' DESC, confidence DESC, kind = 'song' DESC, updated_at DESC
          LIMIT 1) AS conf
       FROM (SELECT DISTINCT value AS id FROM json_each(?)) j JOIN tracks t ON t.id = j.id`,
    )
    .all(JSON.stringify(ids));
  for (const r of rows) {
    const services: TrackBadges["services"] = [];
    if (r.sp) services.push("spotify");
    if (r.yt) services.push("ytmusic");
    const liked: TrackBadges["liked"] = [];
    if (r.sp_like) liked.push("spotify");
    if (r.yt_like) liked.push("ytmusic");
    out.set(r.id, {
      services,
      local: r.local === 1,
      liked,
      matchConfidence: r.conf,
    });
  }
  return out;
}

/** A page of tracks with a local file, by artist (album artist first), album, disc, track. */
export function localTrackPage(
  db: Database,
  offset: number,
  limit: number,
): { ids: number[]; total: number } {
  const ids = db
    .query<Id, [number, number]>(
      `SELECT t.id FROM tracks t
       LEFT JOIN albums al ON al.id = t.album_id
       LEFT JOIN artists aa ON aa.id = al.album_artist_id
       WHERE EXISTS (SELECT 1 FROM local_files WHERE track_id = t.id)
       ORDER BY coalesce(aa.norm, (SELECT a.norm FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                                   WHERE ta.track_id = t.id ORDER BY ta.position LIMIT 1)) IS NULL,
                coalesce(aa.norm, (SELECT a.norm FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                                   WHERE ta.track_id = t.id ORDER BY ta.position LIMIT 1)),
                al.norm IS NULL, al.norm, al.id, coalesce(t.disc_no, 1), t.track_no IS NULL, t.track_no, t.norm, t.id
       LIMIT ? OFFSET ?`,
    )
    .all(limit, offset)
    .map((r) => r.id);
  const total =
    db
      .query<{ n: number }, []>(
        "SELECT count(DISTINCT track_id) AS n FROM local_files WHERE track_id IS NOT NULL",
      )
      .get()?.n ?? 0;
  return { ids, total };
}

export interface AlbumRow {
  id: number;
  title: string;
  artist: string | null;
  year: number | null;
  trackCount: number;
  artUrl: string | null;
}

/** Albums with tracks, by album artist then title (albums without an artist last). */
export function albumPage(
  db: Database,
  offset: number,
  limit: number,
): { items: AlbumRow[]; total: number } {
  const items = db
    .query<AlbumRow, [number, number]>(
      `SELECT al.id, al.title, ar.name AS artist, al.year, count(t.id) AS trackCount, al.art_url AS artUrl
       FROM albums al JOIN tracks t ON t.album_id = al.id
       LEFT JOIN artists ar ON ar.id = al.album_artist_id
       GROUP BY al.id
       ORDER BY ar.norm IS NULL, ar.norm, al.norm, al.id
       LIMIT ? OFFSET ?`,
    )
    .all(limit, offset);
  const total =
    db
      .query<{ n: number }, []>(
        "SELECT count(DISTINCT album_id) AS n FROM tracks WHERE album_id IS NOT NULL",
      )
      .get()?.n ?? 0;
  return { items, total };
}

export interface ArtistRow {
  id: number;
  name: string;
  /** Distinct tracks the artist is credited on. */
  trackCount: number;
}

/** Artists credited on at least one track, by name. */
export function artistPage(
  db: Database,
  offset: number,
  limit: number,
): { items: ArtistRow[]; total: number } {
  const items = db
    .query<ArtistRow, [number, number]>(
      `SELECT a.id, a.name, count(DISTINCT ta.track_id) AS trackCount
       FROM artists a JOIN track_artists ta ON ta.artist_id = a.id
       GROUP BY a.id ORDER BY a.norm, a.id
       LIMIT ? OFFSET ?`,
    )
    .all(limit, offset);
  const total =
    db.query<{ n: number }, []>("SELECT count(DISTINCT artist_id) AS n FROM track_artists").get()
      ?.n ?? 0;
  return { items, total };
}

/** Whether an album / artist row exists (NOT_FOUND checks). */
export function albumExists(db: Database, id: number): boolean {
  return db.query<Id, [number]>("SELECT id FROM albums WHERE id = ?").get(id) !== null;
}

export function artistExists(db: Database, id: number): boolean {
  return db.query<Id, [number]>("SELECT id FROM artists WHERE id = ?").get(id) !== null;
}

export function libraryStats(db: Database): LibraryStats {
  const s = stmts(db).stats.get();
  return (
    s ?? {
      tracks: 0,
      albums: 0,
      artists: 0,
      files: 0,
      totalDurationMs: 0,
      totalBytes: 0,
    }
  );
}

// ── search ──────────────────────────────────────────────────────────────────────────────────────

const FTS_CANDIDATES = 100;
/**
 * Ranking (bm25) costs about 1 µs per matching track, so an OR with a word that matches tens of thousands of tracks
 * ("the") takes 50 ms on a 100k-track library. Such words are left out of the fallback while a rarer one remains.
 */
const COMMON_MATCHES = 2000;
const NAME_CANDIDATES = 200;
const KIND_ORDER: Record<HitKind, number> = { track: 0, album: 1, artist: 2 };

function trackCandidates(db: Database, tokens: string[]): number[] {
  const { ftsSearch, ftsCount } = stmts(db);
  const terms = tokens.map((t) => `"${t.replaceAll('"', '""')}"*`);
  const all = ftsSearch.all({ q: terms.join(" "), limit: FTS_CANDIDATES });
  if (all.length > 0 || terms.length === 1) return all.map((r) => r.id);
  // No track has every word (typo, extra word): fall back to any word and let scoring sort it out.
  const rare = terms.filter(
    (q) => ftsCount.get({ q, cap: COMMON_MATCHES + 1 })!.n <= COMMON_MATCHES,
  );
  const any = rare.length > 0 ? rare : terms;
  return ftsSearch.all({ q: any.join(" OR "), limit: FTS_CANDIDATES }).map((r) => r.id);
}

/** Fuzzy search over local tracks, albums and artists; best first. */
export function searchLocal(
  db: Database,
  query: string,
  opts: { kinds?: HitKind[]; limit?: number } = {},
): SearchHit[] {
  const parsed = parseQuery(query);
  if (!parsed) return [];
  const { tokens } = parsed;
  const kinds = opts.kinds ?? ["track", "album", "artist"];
  const s = stmts(db);
  const hits: SearchHit[] = [];

  if (kinds.includes("track")) {
    for (const t of getTracks(db, trackCandidates(db, tokens))) {
      const label = t.artists.length > 0 ? `${t.artists.join(", ")} — ${t.title}` : t.title;
      hits.push({
        kind: "track",
        id: t.id,
        label,
        score: trackScore(parsed, t.title, t.artists),
        track: t,
      });
    }
  }

  // Name lookups go through the longest query word; FTS only indexes tracks.
  const tok = tokens.reduce((a, b) => (b.length > a.length ? b : a));
  if (kinds.includes("album")) {
    for (const al of s.albumCandidates.all({ tok, limit: NAME_CANDIDATES })) {
      const label = al.artist ? `${al.artist} — ${al.title}` : al.title;
      hits.push({
        kind: "album",
        id: al.id,
        label,
        score: albumScore(parsed, al.title, al.artist),
      });
    }
  }
  if (kinds.includes("artist")) {
    for (const ar of s.artistCandidates.all({ tok, limit: NAME_CANDIDATES })) {
      hits.push({
        kind: "artist",
        id: ar.id,
        label: ar.name,
        score: artistScore(parsed, ar.name),
      });
    }
  }

  hits.sort((a, b) => b.score - a.score || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id - b.id);
  return hits.slice(0, opts.limit ?? 20);
}

// ── scan writes ─────────────────────────────────────────────────────────────────────────────────

function artistId(s: Stmts, name: string): number {
  const norm = normArtist(name);
  const found = s.artistByNorm.get({ norm });
  if (found) return found.id;
  return s.insertArtist.get({ name, norm })!.id;
}

function albumId(
  s: Stmts,
  a: {
    album: string | null;
    albumArtist: string | null;
    artists: string[];
    year: number | null;
  },
): number | null {
  if (a.album === null || a.album.trim() === "") return null;
  const artistName = a.albumArtist ?? a.artists[0] ?? null;
  const artist = artistName === null ? null : artistId(s, artistName);
  const norm = normalize(a.album);
  const found = s.albumByNorm.get({ norm, artist });
  if (!found) return s.insertAlbum.get({ title: a.album, norm, year: a.year, artist })!.id;
  if (a.year !== null) s.fillAlbumYear.run({ id: found.id, year: a.year });
  return found.id;
}

function insertTrackRows(
  s: Stmts,
  t: {
    title: string;
    artists: string[];
    album: string | null;
    albumId: number | null;
    trackNo: number | null;
    discNo: number | null;
    durationMs: number;
    isrc: string | null;
  },
  now: number,
): number {
  const track = s.insertTrack.get({
    title: t.title,
    norm: normTitle(t.title),
    album: t.albumId,
    trackNo: t.trackNo,
    discNo: t.discNo,
    duration: Math.round(t.durationMs),
    isrc: t.isrc,
    now,
  })!.id;
  t.artists.forEach((name, pos) => {
    s.insertTrackArtist.run({ track, artist: artistId(s, name), pos });
  });
  s.ftsInsert.run({
    id: track,
    title: normalize(t.title),
    artists: t.artists.map(normArtist).join(" "),
    album: t.album === null ? "" : normalize(t.album),
  });
  return track;
}

/**
 * Create a canonical track (with artists, album and FTS row) for a provider item that matched nothing in the
 * catalog. Runs inside the caller's transaction; the caller adds the provider link. Returns the track id.
 */
export function insertProviderTrack(db: Database, t: ProviderTrack, now: number): number {
  const s = stmts(db);
  const artists = t.artists.map((a) => a.name);
  const album = t.album ?? null;
  const albumRow = albumId(s, {
    album: album?.name ?? null,
    albumArtist: null,
    artists,
    year: album?.year ?? null,
  });
  const art = album?.artUrl ?? t.artUrl;
  if (albumRow !== null && art) s.fillAlbumArt.run({ id: albumRow, url: art });
  return insertTrackRows(
    s,
    {
      title: t.title,
      artists,
      album: album?.name ?? null,
      albumId: albumRow,
      trackNo: album?.trackNo ?? null,
      discNo: album?.discNo ?? null,
      durationMs: t.durationMs,
      isrc: t.isrc ?? null,
    },
    now,
  );
}

/** A new canonical track with the same metadata as `id` (for splitting links off it). Returns the new id. */
export function copyTrack(db: Database, id: number, now: number): number | null {
  const t = getTracks(db, [id])[0];
  if (!t) return null;
  return insertTrackRows(stmts(db), t, now);
}

/** Delete a canonical track and its FTS row; links, likes and rows must have moved off it first. */
export function deleteTrack(db: Database, id: number): void {
  const s = stmts(db);
  s.ftsDelete.run({ id });
  db.query("DELETE FROM tracks WHERE id = ?").run(id);
}

/** Tracks whose title and artists share words with the given ones (merge-linking candidates, PLAN §7.1). */
export function similarTracks(db: Database, title: string, artists: string[]): TrackView[] {
  const words = [...normTitle(title).split(" "), ...normArtist(artists[0] ?? "").split(" ")]
    .filter(Boolean)
    .map((w) => `"${w.replaceAll('"', '""')}"`);
  if (words.length === 0) return [];
  const ids = stmts(db)
    .ftsSearch.all({ q: words.join(" "), limit: 20 })
    .map((r) => r.id);
  return getTracks(db, ids);
}

/**
 * Insert or update the track behind a scanned file (artists, album, track, track_artists, FTS row, local_files row).
 * Runs inside the caller's transaction. Returns the track id.
 */
export function upsertScannedFile(db: Database, f: ScannedFile, now: number): number {
  const s = stmts(db);
  const existing = s.fileByPath.get({ path: f.path });
  // A file wv downloaded was tagged from its canonical track: the track's metadata (album with art, artists from the
  // provider) stays the source of truth, and only the file's own facts are refreshed.
  if (existing?.owned && existing.track_id != null) {
    s.updateFile.run({
      track: existing.track_id,
      path: f.path,
      format: f.format,
      bitrate: f.bitrate,
      size: f.size,
      mtime: Math.trunc(f.mtimeMs),
      hash: f.quickHash,
      gain: f.rgTrackGain,
    });
    return existing.track_id;
  }
  const album = albumId(s, f);
  let track: number;
  if (existing?.track_id != null) {
    track = existing.track_id;
    s.updateTrack.run({
      id: track,
      title: f.title,
      norm: normTitle(f.title),
      album,
      trackNo: f.trackNo,
      discNo: f.discNo,
      duration: Math.round(f.durationMs),
      isrc: f.isrc,
      now,
    });
    s.clearTrackArtists.run({ id: track });
    s.ftsDelete.run({ id: track });
    f.artists.forEach((name, pos) => {
      s.insertTrackArtist.run({ track, artist: artistId(s, name), pos });
    });
    s.ftsInsert.run({
      id: track,
      title: normalize(f.title),
      artists: f.artists.map(normArtist).join(" "),
      album: f.album === null ? "" : normalize(f.album),
    });
  } else {
    track = insertTrackRows(s, { ...f, albumId: album }, now);
  }
  const file: FileParams = {
    track,
    path: f.path,
    format: f.format,
    bitrate: f.bitrate,
    size: f.size,
    mtime: Math.trunc(f.mtimeMs),
    hash: f.quickHash,
    gain: f.rgTrackGain,
  };
  if (existing) s.updateFile.run(file);
  else s.insertFile.run(file);
  return track;
}

/** Every local file whose path starts with `prefix` (pass a directory with a trailing separator). */
export function localFilesUnder(db: Database, prefix: string): LocalFileRow[] {
  return stmts(db)
    .filesUnder.all({ prefix })
    .map((r) => ({
      id: r.id,
      trackId: r.track_id,
      path: r.path,
      size: r.size,
      mtime: r.mtime,
      quickHash: r.quick_hash,
    }));
}

/** Point an existing local_files row at a new path (rename detection keeps its track). */
export function moveLocalFile(db: Database, fileId: number, path: string): void {
  stmts(db).moveFile.run({ id: fileId, path });
}

/**
 * Forget a vanished file. Its track goes too unless another file, a provider link, a like or a playlist still
 * references it. Returns whether the track was deleted.
 */
export function removeLocalFile(db: Database, path: string): boolean {
  const s = stmts(db);
  const row = s.deleteFile.get({ path });
  const track = row?.track_id;
  if (track == null || s.trackReferenced.get({ id: track })?.used) return false;
  s.ftsDelete.run({ id: track });
  s.deleteTrack.run({ id: track });
  return true;
}

/** Delete a track nothing references any more (no file, link, like or playlist row). Returns whether it went. */
export function dropTrackIfUnused(db: Database, id: number): boolean {
  const s = stmts(db);
  if (s.trackReferenced.get({ id })?.used) return false;
  s.ftsDelete.run({ id });
  s.deleteTrack.run({ id });
  return true;
}

/**
 * A provider seen again for an existing canonical track may know what the first import didn't: fill a missing
 * track/disc number (album imports after a like or a search hit). Known values are never overwritten.
 */
export function fillTrackNumbers(db: Database, id: number, t: ProviderTrack): void {
  const trackNo = t.album?.trackNo ?? null;
  const discNo = t.album?.discNo ?? null;
  if (trackNo === null && discNo === null) return;
  db.query(
    `UPDATE tracks SET track_no = COALESCE(track_no, ?1), disc_no = COALESCE(disc_no, ?2)
     WHERE id = ?3 AND (track_no IS NULL OR disc_no IS NULL)`,
  ).run(trackNo, discNo, id);
}

/** Drop albums without tracks, then artists nobody references. */
export function pruneOrphans(db: Database): void {
  const s = stmts(db);
  s.pruneAlbums.run();
  s.pruneArtists.run();
}
