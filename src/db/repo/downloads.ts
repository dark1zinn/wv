import type { Database } from "bun:sqlite";
import type { DownloadFormat, DownloadStatus } from "../../ipc/protocol.ts";
import { dropTrackIfUnused, pruneOrphans } from "./library.ts";

/** Durable download jobs (PLAN §9.4, §12): the daemon's queue survives restarts and crashes. */

export interface DownloadRow {
  id: number;
  trackId: number;
  status: DownloadStatus;
  format: DownloadFormat;
  progress: number;
  attempts: number;
  error: string | null;
  path: string | null;
  videoId: string | null;
  pid: number | null;
  nextAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface DbRow {
  id: number;
  track_id: number;
  status: DownloadStatus;
  format: DownloadFormat;
  progress: number;
  attempts: number;
  error: string | null;
  path: string | null;
  video_id: string | null;
  pid: number | null;
  next_at: number | null;
  created_at: number;
  updated_at: number;
}

const COLS =
  "id, track_id, status, format, progress, attempts, error, path, video_id, pid, next_at, created_at, updated_at";

function toRow(r: DbRow): DownloadRow {
  return {
    id: r.id,
    trackId: r.track_id,
    status: r.status,
    format: r.format,
    progress: r.progress,
    attempts: r.attempts,
    error: r.error,
    path: r.path,
    videoId: r.video_id,
    pid: r.pid,
    nextAt: r.next_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const ACTIVE: readonly DownloadStatus[] = ["queued", "running"];

export interface EnqueueResult {
  ids: number[];
  skipped: { downloaded: number; active: number };
}

/**
 * Queue a job per track, in the given order (duplicates collapse). Tracks with any local file (wv's or the user's) or
 * a live job are skipped.
 */
export function enqueueDownloads(
  db: Database,
  trackIds: readonly number[],
  format: DownloadFormat,
  now: number,
): EnqueueResult {
  const hasFile = db.query<{ one: 1 }, [number]>(
    "SELECT 1 AS one FROM local_files WHERE track_id = ? LIMIT 1",
  );
  const live = db.query<{ one: 1 }, [number]>(
    "SELECT 1 AS one FROM downloads WHERE track_id = ? AND status IN ('queued', 'running') LIMIT 1",
  );
  const insert = db.query<{ id: number }, [number, string, number, number]>(
    `INSERT INTO downloads (track_id, status, format, attempts, progress, created_at, updated_at)
     VALUES (?1, 'queued', ?2, 0, 0, ?3, ?4) RETURNING id`,
  );
  const out: EnqueueResult = { ids: [], skipped: { downloaded: 0, active: 0 } };
  db.transaction(() => {
    for (const trackId of new Set(trackIds)) {
      if (hasFile.get(trackId)) out.skipped.downloaded++;
      else if (live.get(trackId)) out.skipped.active++;
      else out.ids.push(insert.get(trackId, format, now, now)!.id);
    }
  })();
  return out;
}

/** Start the oldest queued job that may run now: it becomes `running` and its attempt is counted. */
export function claimNext(db: Database, now: number): DownloadRow | null {
  const r = db
    .query<DbRow, [number]>(
      `UPDATE downloads SET status = 'running', attempts = attempts + 1, error = NULL, next_at = NULL,
         progress = 0, updated_at = ?1
       WHERE id = (SELECT id FROM downloads WHERE status = 'queued' AND (next_at IS NULL OR next_at <= ?1)
                   ORDER BY id LIMIT 1)
       RETURNING ${COLS}`,
    )
    .get(now);
  return r ? toRow(r) : null;
}

/** When the next waiting job becomes ready (epoch ms), or null when none waits. */
export function nextWakeAt(db: Database, now: number): number | null {
  return (
    db
      .query<{ at: number | null }, [number]>(
        "SELECT MIN(next_at) AS at FROM downloads WHERE status = 'queued' AND next_at > ?",
      )
      .get(now)?.at ?? null
  );
}

export function getDownload(db: Database, id: number): DownloadRow | null {
  const r = db.query<DbRow, [number]>(`SELECT ${COLS} FROM downloads WHERE id = ?`).get(id);
  return r ? toRow(r) : null;
}

export function setDownloadVideo(db: Database, id: number, videoId: string, now: number): void {
  db.query("UPDATE downloads SET video_id = ?, updated_at = ? WHERE id = ?").run(videoId, now, id);
}

export function setDownloadPid(db: Database, id: number, pid: number | null): void {
  db.query("UPDATE downloads SET pid = ? WHERE id = ?").run(pid, id);
}

export function finishDownload(db: Database, id: number, path: string, now: number): void {
  db.query(
    `UPDATE downloads SET status = 'done', path = ?, progress = 1, error = NULL, pid = NULL, next_at = NULL,
       updated_at = ? WHERE id = ?`,
  ).run(path, now, id);
}

export function failDownload(db: Database, id: number, error: string, now: number): void {
  db.query(
    "UPDATE downloads SET status = 'failed', error = ?, pid = NULL, next_at = NULL, updated_at = ? WHERE id = ?",
  ).run(error, now, id);
}

/**
 * Put a running job back in the queue until `nextAt`. `refund` gives the attempt back: a throttle or a shutdown
 * isn't the job's fault.
 */
export function requeueDownload(
  db: Database,
  id: number,
  o: { nextAt: number | null; error?: string | null; refund?: boolean },
  now: number,
): void {
  db.query(
    `UPDATE downloads SET status = 'queued', next_at = ?, error = ?, pid = NULL, progress = 0,
       attempts = MAX(0, attempts - ?), updated_at = ? WHERE id = ? AND status = 'running'`,
  ).run(o.nextAt, o.error ?? null, o.refund ? 1 : 0, now, id);
}

/** Cancel live jobs (the ids, or all). Returns the ids that changed and which of them were running. */
export function cancelDownloads(
  db: Database,
  ids: readonly number[] | null,
  now: number,
): { ids: number[]; running: number[] } {
  const filter = ids ? JSON.stringify(ids) : null;
  const where =
    "status IN ('queued', 'running') AND (?1 IS NULL OR id IN (SELECT value FROM json_each(?1)))";
  return db.transaction(() => {
    const rows = db
      .query<{ id: number; status: DownloadStatus }, [string | null]>(
        `SELECT id, status FROM downloads WHERE ${where}`,
      )
      .all(filter);
    db.query<unknown, [string | null, number]>(
      `UPDATE downloads SET status = 'canceled', pid = NULL, next_at = NULL, updated_at = ?2 WHERE ${where}`,
    ).run(filter, now);
    return {
      ids: rows.map((r) => r.id),
      running: rows.filter((r) => r.status === "running").map((r) => r.id),
    };
  })();
}

/**
 * Queue failed or canceled jobs again (the ids, or every failed one), with fresh attempts. A job whose track got
 * another live job or a file meanwhile stays as it is.
 */
export function retryDownloads(db: Database, ids: readonly number[] | null, now: number): number[] {
  return db
    .query<{ id: number }, [string | null, number]>(
      `UPDATE OR IGNORE downloads SET status = 'queued', attempts = 0, error = NULL, next_at = NULL, progress = 0,
         updated_at = ?2
       WHERE (CASE WHEN ?1 IS NULL THEN status = 'failed'
                   ELSE status IN ('failed', 'canceled') AND id IN (SELECT value FROM json_each(?1)) END)
         AND NOT EXISTS (SELECT 1 FROM local_files f WHERE f.track_id = downloads.track_id)
       RETURNING id`,
    )
    .all(ids ? JSON.stringify(ids) : null, now)
    .map((r) => r.id);
}

/** Jobs a previous daemon left `running` (it crashed or was killed), with the yt-dlp pid it recorded. */
export function orphanedDownloads(db: Database): { id: number; pid: number | null }[] {
  return db
    .query<{ id: number; pid: number | null }, []>(
      "SELECT id, pid FROM downloads WHERE status = 'running' ORDER BY id",
    )
    .all();
}

/**
 * Newest first. Without a status filter: every queued, running and failed job, plus the 20 latest finished
 * (done/canceled) ones.
 */
export function listDownloads(
  db: Database,
  o: { status?: readonly DownloadStatus[]; limit?: number } = {},
): DownloadRow[] {
  const limit = o.limit ?? 1000;
  if (o.status) {
    return db
      .query<DbRow, [string, number]>(
        `SELECT ${COLS} FROM downloads WHERE status IN (SELECT value FROM json_each(?))
         ORDER BY id DESC LIMIT ?`,
      )
      .all(JSON.stringify(o.status), limit)
      .map(toRow);
  }
  return db
    .query<DbRow, [number]>(
      `SELECT ${COLS} FROM (
         SELECT * FROM downloads WHERE status IN ('queued', 'running', 'failed')
         UNION ALL
         SELECT * FROM (SELECT * FROM downloads WHERE status IN ('done', 'canceled') ORDER BY id DESC LIMIT 20)
       ) ORDER BY id DESC LIMIT ?`,
    )
    .all(limit)
    .map(toRow);
}

export function downloadCounts(db: Database): Record<DownloadStatus, number> {
  const out: Record<DownloadStatus, number> = {
    queued: 0,
    running: 0,
    done: 0,
    failed: 0,
    canceled: 0,
  };
  for (const r of db
    .query<{ status: DownloadStatus; n: number }, []>(
      "SELECT status, COUNT(*) AS n FROM downloads GROUP BY status",
    )
    .all())
    out[r.status] = r.n;
  return out;
}

/** Liked tracks (any service) without a local file, a live job or a failed one: what auto-download queues. */
export function likedWithoutDownload(db: Database, limit: number): number[] {
  return db
    .query<{ track_id: number }, [number]>(
      `SELECT l.track_id FROM likes l
       WHERE NOT EXISTS (SELECT 1 FROM local_files f WHERE f.track_id = l.track_id)
         AND NOT EXISTS (SELECT 1 FROM downloads d WHERE d.track_id = l.track_id
                         AND d.status IN ('queued', 'running', 'failed', 'canceled'))
       GROUP BY l.track_id ORDER BY MAX(l.liked_at) DESC LIMIT ?`,
    )
    .all(limit)
    .map((r) => r.track_id);
}

export interface OwnedFile {
  trackId: number;
  path: string;
  format: string;
  bitrate: number | null;
  size: number;
  mtimeMs: number;
  quickHash: string;
  rgTrackGain: number | null;
}

/**
 * Record a file wv downloaded (owned: wv may replace or delete it; the scan keeps its track). A scan that reached the
 * file first (between the move and this call) created a track from its tags: the canonical one replaces it.
 */
export function addOwnedFile(db: Database, f: OwnedFile): void {
  const scanned = db
    .query<{ track_id: number | null }, [string]>("SELECT track_id FROM local_files WHERE path = ?")
    .get(f.path)?.track_id;
  db.query(
    `INSERT INTO local_files (track_id, path, format, bitrate, size, mtime, quick_hash, owned, rg_track_gain)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT(path) DO UPDATE SET track_id = excluded.track_id, format = excluded.format,
       bitrate = excluded.bitrate, size = excluded.size, mtime = excluded.mtime, quick_hash = excluded.quick_hash,
       owned = 1, rg_track_gain = excluded.rg_track_gain`,
  ).run(
    f.trackId,
    f.path,
    f.format,
    f.bitrate,
    f.size,
    Math.trunc(f.mtimeMs),
    f.quickHash,
    f.rgTrackGain,
  );
  if (scanned != null && scanned !== f.trackId && dropTrackIfUnused(db, scanned)) pruneOrphans(db);
}
