/**
 * `scan` worker (PLAN §6.2, §12): walks the library root, reads tags with ffprobe, hashes files for rename detection,
 * and writes the results through its own SQLite connection in `BEGIN IMMEDIATE` batches.
 */
import { readdir, stat } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import * as v from "valibot";
import type { LogFields, Logger, LogLevel } from "../core/log.ts";
import { splitArtists } from "../core/text/normalize.ts";
import { openDb } from "../db/index.ts";
import {
  type LocalFileRow,
  localFilesUnder,
  moveLocalFile,
  pruneOrphans,
  removeLocalFile,
  type ScannedFile,
  upsertScannedFile,
} from "../db/repo/library.ts";
import { type Emit, serveWorker } from "./rpc.ts";

export interface ScanParams {
  dbFile: string;
  root: string;
  ffprobePath: string;
  full: boolean;
}

export interface ScanCounts {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  errors: { path: string; message: string }[];
}

export type ScanApi = { scan: { params: ScanParams; result: ScanCounts } };
export type ScanEvents = {
  progress: { scanned: number; total: number };
  log: { level: LogLevel; msg: string; fields: LogFields };
};

const AUDIO_EXT: Record<string, true> = {
  ".opus": true,
  ".ogg": true,
  ".oga": true,
  ".m4a": true,
  ".mp4": true,
  ".aac": true,
  ".mp3": true,
  ".flac": true,
  ".wav": true,
  ".wv": true,
  ".ape": true,
  ".alac": true,
  ".aiff": true,
  ".aif": true,
};
const BATCH = 500;
const PROBE_CONCURRENCY = 4;
const HASH_SPAN = 64 * 1024;
const PROGRESS_EVERY = 25;

interface Found {
  path: string;
  size: number;
  mtimeMs: number;
}

async function walk(dir: string, out: Found[], log: Logger): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    log.warn("cannot read directory", { dir, error: String(e) });
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      await walk(path, out, log);
      continue;
    }
    // Symlinked directories are not followed (no loop detection needed); symlinked files are.
    if (!(e.isFile() || e.isSymbolicLink()) || !AUDIO_EXT[extname(e.name).toLowerCase()]) continue;
    try {
      const st = await stat(path);
      if (st.isFile()) out.push({ path, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // Dangling symlink or the file vanished mid-walk.
    }
  }
}

/** sha1 over the first and last 64 KiB plus the size: cheap, and stable across renames and moves. */
async function quickHash(path: string, size: number): Promise<string> {
  const file = Bun.file(path);
  const h = new Bun.CryptoHasher("sha1");
  if (size <= 2 * HASH_SPAN) {
    h.update(await file.arrayBuffer());
  } else {
    h.update(await file.slice(0, HASH_SPAN).arrayBuffer());
    h.update(await file.slice(size - HASH_SPAN, size).arrayBuffer());
  }
  h.update(String(size));
  return h.digest("hex");
}

const Tags = v.record(v.string(), v.string());
const Probe = v.object({
  format: v.optional(
    v.object({
      duration: v.optional(v.string()),
      bit_rate: v.optional(v.string()),
      tags: v.optional(Tags),
    }),
  ),
  streams: v.optional(
    v.array(
      v.object({
        codec_type: v.optional(v.string()),
        codec_name: v.optional(v.string()),
        duration: v.optional(v.string()),
        bit_rate: v.optional(v.string()),
        tags: v.optional(Tags),
      }),
    ),
  ),
});

function num(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/** "3/12" → 3 */
function leadingInt(s: string | undefined): number | null {
  const m = s?.match(/^\s*(\d+)/);
  return m ? Number(m[1]) : null;
}

function nonEmpty(s: string | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

async function probe(
  ffprobe: string,
  found: Found,
  root: string,
): Promise<Omit<ScannedFile, "quickHash">> {
  const proc = Bun.spawn(
    [ffprobe, "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", found.path],
    { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
  );
  const [out, code] = await Promise.all([proc.stdout.text(), proc.exited]);
  if (code !== 0) throw new Error(`ffprobe exited with ${code}`);
  const parsed = v.safeParse(Probe, JSON.parse(out));
  if (!parsed.success) throw new Error(`unexpected ffprobe output: ${parsed.issues[0].message}`);
  const { format, streams = [] } = parsed.output;
  const audio = streams.find((s) => s.codec_type === "audio");
  if (!audio) throw new Error("no audio stream");

  // Tag keys are case-insensitive; Ogg/Opus keep tags on the stream, most containers on the format.
  const tags: Record<string, string> = {};
  for (const src of [audio.tags, format?.tags]) {
    for (const [k, val] of Object.entries(src ?? {})) {
      const key = k.toLowerCase();
      if (!Object.hasOwn(tags, key)) tags[key] = val;
    }
  }

  const rel = found.path.slice(root.length + 1).split(sep);
  // root/<artist>/<album>/<file>: folders stand in for missing tags.
  const folderAlbum = rel.length >= 2 ? (rel[rel.length - 2] ?? null) : null;
  const folderArtist = rel.length >= 3 ? (rel[rel.length - 3] ?? null) : null;
  const artistTag = nonEmpty(tags.artist ?? tags.artists ?? tags.performer);
  const year = (tags.date ?? tags.year ?? tags.originaldate)?.match(/\d{4}/)?.[0];
  const duration = num(format?.duration) ?? num(audio.duration) ?? 0;
  const bitrate = num(audio.bit_rate) ?? num(format?.bit_rate);

  return {
    path: found.path,
    size: found.size,
    mtimeMs: found.mtimeMs,
    format: audio.codec_name ?? (extname(found.path).slice(1).toLowerCase() || null),
    bitrate: bitrate === null ? null : Math.round(bitrate),
    durationMs: Math.round(duration * 1000),
    title: nonEmpty(tags.title) ?? basename(found.path, extname(found.path)),
    artists: artistTag ? splitArtists(artistTag) : folderArtist ? [folderArtist] : [],
    album: nonEmpty(tags.album) ?? folderAlbum,
    albumArtist: nonEmpty(tags.album_artist ?? tags.albumartist ?? tags["album artist"]),
    year: year ? Number(year) : null,
    trackNo: leadingInt(tags.track ?? tags.tracknumber),
    discNo: leadingInt(tags.disc ?? tags.discnumber),
    isrc: nonEmpty(tags.isrc ?? tags.tsrc),
    rgTrackGain: num(tags.replaygain_track_gain),
  };
}

type Probed = { file: ScannedFile; existing: LocalFileRow | undefined };

async function scan(p: ScanParams, emit: Emit<ScanEvents>, log: Logger): Promise<ScanCounts> {
  const counts: ScanCounts = { added: 0, updated: 0, removed: 0, unchanged: 0, errors: [] };
  const root = resolve(p.root);
  try {
    if (!(await stat(root)).isDirectory()) return counts;
  } catch {
    // A missing root (e.g. unmounted drive) must not read as "every file was deleted".
    return counts;
  }

  const found: Found[] = [];
  await walk(root, found, log);
  const total = found.length;
  let scanned = 0;
  const progress = (force = false) => {
    if (force || scanned % PROGRESS_EVERY === 0) emit("progress", { scanned, total });
  };
  progress(true);

  const db = openDb(p.dbFile, { log });
  try {
    const known: Record<string, LocalFileRow> = {};
    for (const row of localFilesUnder(db, root + sep)) known[row.path] = row;
    const vanished: Record<string, LocalFileRow> = { ...known };

    const todo: Found[] = [];
    for (const f of found) {
      const row = known[f.path];
      delete vanished[f.path];
      if (row && !p.full && row.size === f.size && row.mtime === Math.trunc(f.mtimeMs)) {
        counts.unchanged++;
        scanned++;
        progress();
      } else {
        todo.push(f);
      }
    }
    // A new file with the hash of a vanished one is that file renamed or moved.
    const vanishedByHash: Record<string, LocalFileRow[]> = {};
    for (const row of Object.values(vanished)) {
      if (row.quickHash) (vanishedByHash[row.quickHash] ??= []).push(row);
    }

    for (let start = 0; start < todo.length; start += BATCH) {
      const batch = todo.slice(start, start + BATCH);
      const probed: Probed[] = [];
      let next = 0;
      const runner = async () => {
        while (next < batch.length) {
          const f = batch[next++]!;
          try {
            const [hash, tags] = await Promise.all([
              quickHash(f.path, f.size),
              probe(p.ffprobePath, f, root),
            ]);
            probed.push({ file: { ...tags, quickHash: hash }, existing: known[f.path] });
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            counts.errors.push({ path: f.path, message });
            log.warn("cannot read file", { path: f.path, error: message });
          }
          scanned++;
          progress();
        }
      };
      await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, batch.length) }, runner));
      // Probes finish in any order; write in path order so ids and rename pairing are deterministic.
      probed.sort((a, b) => (a.file.path < b.file.path ? -1 : 1));

      const now = Date.now();
      db.transaction(() => {
        for (const { file, existing } of probed) {
          if (existing) {
            upsertScannedFile(db, file, now);
            counts.updated++;
            continue;
          }
          const moved = vanishedByHash[file.quickHash]?.shift();
          if (moved) {
            delete vanished[moved.path];
            moveLocalFile(db, moved.id, file.path);
            log.debug("file renamed", { from: moved.path, to: file.path });
            counts.updated++;
          } else {
            counts.added++;
          }
          upsertScannedFile(db, file, now);
        }
      }).immediate();
    }

    const gone = Object.keys(vanished);
    for (let start = 0; start < gone.length; start += BATCH) {
      db.transaction(() => {
        for (const path of gone.slice(start, start + BATCH)) removeLocalFile(db, path);
      }).immediate();
    }
    counts.removed = gone.length;
    db.transaction(() => pruneOrphans(db)).immediate();
  } finally {
    db.close();
  }
  progress(true);
  return counts;
}

function workerLogger(emit: Emit<ScanEvents>, bindings: LogFields): Logger {
  const at =
    (level: LogLevel) =>
    (msg: string, fields: LogFields = {}) =>
      emit("log", { level, msg, fields: { ...bindings, ...fields } });
  return {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: (more) => workerLogger(emit, { ...bindings, ...more }),
  };
}

// Only when started as a worker; importing this module for its types must not hijack the main thread.
if (!Bun.isMainThread) {
  serveWorker<ScanApi, ScanEvents>({
    scan: (params, emit) => scan(params, emit, workerLogger(emit, { worker: "scan" })),
  });
}
