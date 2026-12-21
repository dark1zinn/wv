import type { Database } from "bun:sqlite";
import { ratio, tokenSetRatio } from "../../core/text/fuzzy.ts";
import { normalize, normArtist, normTitle } from "../../core/text/normalize.ts";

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
      [{ title: string; norm: string; year: number | null; artist: number | null }]
    >(
      "INSERT INTO albums (title, norm, year, album_artist_id) VALUES ($title, $norm, $year, $artist) RETURNING id",
    ),
    fillAlbumYear: db.prepare<unknown, [{ id: number; year: number }]>(
      "UPDATE albums SET year = $year WHERE id = $id AND year IS NULL",
    ),
    fileByPath: db.prepare<{ id: number; track_id: number | null }, [{ path: string }]>(
      "SELECT id, track_id FROM local_files WHERE path = $path",
    ),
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
              t.track_no, t.disc_no, t.duration_ms, lf.path, lf.format, lf.bitrate,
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
      `SELECT al.id, al.title, al.norm, ar.name AS artist, ar.norm AS artist_norm
       FROM albums al LEFT JOIN artists ar ON ar.id = al.album_artist_id
       WHERE instr(al.norm, $tok) > 0 OR instr(ar.norm, $tok) > 0 LIMIT $limit`,
    ),
    artistCandidates: db.prepare<
      { id: number; name: string; norm: string },
      [{ tok: string; limit: number }]
    >("SELECT id, name, norm FROM artists WHERE instr(norm, $tok) > 0 LIMIT $limit"),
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

export function libraryStats(db: Database): LibraryStats {
  const s = stmts(db).stats.get();
  return s ?? { tracks: 0, albums: 0, artists: 0, files: 0, totalDurationMs: 0, totalBytes: 0 };
}

// ── search ──────────────────────────────────────────────────────────────────────────────────────

const FTS_CANDIDATES = 100;
const NAME_CANDIDATES = 200;
const KIND_ORDER: Record<HitKind, number> = { track: 0, album: 1, artist: 2 };

/**
 * Similarity of a normalized query to a normalized candidate. Token-set ratio makes word order irrelevant; the plain
 * ratio and the share of candidate words the query covers separate "Hello" from "Hello (Remix)" (both score 1 on
 * token sets); prefix coverage of the query rewards search-as-you-type input ("boh rhap").
 */
function matchScore(q: string, qTokens: string[], cand: string): number {
  if (cand === "") return 0;
  const candTokens = cand.split(" ");
  let qCovered = 0;
  for (const t of qTokens) if (candTokens.some((c) => c.startsWith(t))) qCovered++;
  let candCovered = 0;
  for (const c of candTokens) if (qTokens.some((t) => c.startsWith(t))) candCovered++;
  return (
    0.35 * tokenSetRatio(q, cand) +
    0.25 * ratio(q, cand) +
    0.2 * (qCovered / qTokens.length) +
    0.2 * (candCovered / candTokens.length)
  );
}

function bestScore(q: string, qTokens: string[], cands: string[]): number {
  let best = 0;
  for (const c of cands) best = Math.max(best, matchScore(q, qTokens, c));
  return best;
}

function trackCandidates(db: Database, tokens: string[]): number[] {
  const { ftsSearch } = stmts(db);
  const terms = tokens.map((t) => `"${t.replaceAll('"', '""')}"*`);
  const all = ftsSearch.all({ q: terms.join(" "), limit: FTS_CANDIDATES });
  if (all.length > 0 || terms.length === 1) return all.map((r) => r.id);
  // No track has every word (typo, extra word): fall back to any word and let scoring sort it out.
  return ftsSearch.all({ q: terms.join(" OR "), limit: FTS_CANDIDATES }).map((r) => r.id);
}

/** Fuzzy search over local tracks, albums and artists; best first. */
export function searchLocal(
  db: Database,
  query: string,
  opts: { kinds?: HitKind[]; limit?: number } = {},
): SearchHit[] {
  const q = normalize(query);
  if (q === "") return [];
  const tokens = q.split(" ");
  const kinds = opts.kinds ?? ["track", "album", "artist"];
  const s = stmts(db);
  const hits: SearchHit[] = [];

  if (kinds.includes("track")) {
    for (const t of getTracks(db, trackCandidates(db, tokens))) {
      const title = normTitle(t.title);
      const full = normalize(t.title);
      const artists = t.artists.map(normArtist);
      const cands = [title, ...artists.map((a) => `${a} ${title}`)];
      if (artists.length > 1) cands.push(`${artists.join(" ")} ${title}`);
      if (full !== title) cands.push(full, ...artists.map((a) => `${a} ${full}`));
      const label = t.artists.length > 0 ? `${t.artists.join(", ")} — ${t.title}` : t.title;
      hits.push({ kind: "track", id: t.id, label, score: bestScore(q, tokens, cands), track: t });
    }
  }

  // Name lookups go through the longest query word; FTS only indexes tracks.
  const tok = tokens.reduce((a, b) => (b.length > a.length ? b : a));
  if (kinds.includes("album")) {
    for (const al of s.albumCandidates.all({ tok, limit: NAME_CANDIDATES })) {
      const cands = [al.norm];
      if (al.artist_norm)
        cands.push(`${al.artist_norm} ${al.norm}`, `${al.norm} ${al.artist_norm}`);
      const label = al.artist ? `${al.artist} — ${al.title}` : al.title;
      hits.push({ kind: "album", id: al.id, label, score: bestScore(q, tokens, cands) });
    }
  }
  if (kinds.includes("artist")) {
    for (const ar of s.artistCandidates.all({ tok, limit: NAME_CANDIDATES })) {
      hits.push({
        kind: "artist",
        id: ar.id,
        label: ar.name,
        score: bestScore(q, tokens, [ar.norm]),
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

function albumId(s: Stmts, f: ScannedFile): number | null {
  if (f.album === null || f.album.trim() === "") return null;
  const artistName = f.albumArtist ?? f.artists[0] ?? null;
  const artist = artistName === null ? null : artistId(s, artistName);
  const norm = normalize(f.album);
  const found = s.albumByNorm.get({ norm, artist });
  if (!found) return s.insertAlbum.get({ title: f.album, norm, year: f.year, artist })!.id;
  if (f.year !== null) s.fillAlbumYear.run({ id: found.id, year: f.year });
  return found.id;
}

/**
 * Insert or update the track behind a scanned file (artists, album, track, track_artists, FTS row, local_files row).
 * Runs inside the caller's transaction. Returns the track id.
 */
export function upsertScannedFile(db: Database, f: ScannedFile, now: number): number {
  const s = stmts(db);
  const album = albumId(s, f);
  const params = {
    title: f.title,
    norm: normTitle(f.title),
    album,
    trackNo: f.trackNo,
    discNo: f.discNo,
    duration: Math.round(f.durationMs),
    isrc: f.isrc,
    now,
  };
  const existing = s.fileByPath.get({ path: f.path });
  let track: number;
  if (existing?.track_id != null) {
    track = existing.track_id;
    s.updateTrack.run({ id: track, ...params });
    s.clearTrackArtists.run({ id: track });
    s.ftsDelete.run({ id: track });
  } else {
    track = s.insertTrack.get(params)!.id;
  }
  f.artists.forEach((name, pos) => {
    s.insertTrackArtist.run({ track, artist: artistId(s, name), pos });
  });
  s.ftsInsert.run({
    id: track,
    title: normalize(f.title),
    artists: f.artists.map(normArtist).join(" "),
    album: f.album === null ? "" : normalize(f.album),
  });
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

/** Drop albums without tracks, then artists nobody references. */
export function pruneOrphans(db: Database): void {
  const s = stmts(db);
  s.pruneAlbums.run();
  s.pruneArtists.run();
}
