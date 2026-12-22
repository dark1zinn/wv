import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "../core/config/schema.ts";
import { renderTemplate } from "../core/library-path.ts";
import type { Logger } from "../core/log.ts";
import { fetchLyrics, LRCLIB_USER_AGENT } from "../core/lyrics/lrclib.ts";
import {
  addOwnedFile,
  cancelDownloads,
  claimNext,
  type DownloadRow,
  downloadCounts,
  enqueueDownloads,
  failDownload,
  finishDownload,
  getDownload,
  listDownloads,
  likedWithoutDownload,
  nextWakeAt,
  orphanedDownloads,
  requeueDownload,
  retryDownloads,
  setDownloadPid,
  setDownloadVideo,
} from "../db/repo/downloads.ts";
import { getTracks, type TrackView } from "../db/repo/library.ts";
import { getLyrics, lyricsStale, putLyrics } from "../db/repo/lyrics.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import { isOfflineError, type Network } from "./network.ts";
import type { Resolver } from "./resolve.ts";
import { trackInfoMap } from "./trackinfo.ts";
import type {
  DownloadEnqueueView,
  DownloadFormat,
  DownloadListView,
  DownloadStatus,
  DownloadView,
  Notifications,
} from "../ipc/protocol.ts";
import type { TrackTags } from "../tools/ffmpeg.ts";
import type { YtdlpBinary } from "../tools/ytdlp.ts";
import {
  createWorkerClient,
  type RpcPort,
  type WorkerClient,
  WorkerError,
} from "../workers/rpc.ts";
import type {
  DownloadApi,
  DownloadDone,
  DownloadEvents,
  DownloadJob,
  DownloadPhase,
} from "../workers/download.ts";

/**
 * Download queue (PLAN §9.4, §12, §23): durable jobs in SQLite, run `downloads.concurrency` at a time by the
 * `download` worker. Throttling (HTTP 429, bot checks) pauses every job with exponential backoff; other failures
 * retry a few times; a daemon that died mid-download leaves jobs `running`, which the next one requeues after
 * stopping the yt-dlp it left behind (yt-dlp then resumes its `.part`).
 */

/** Attempts per job before it fails for good (throttles and shutdowns don't count). */
const MAX_ATTEMPTS = 3;
const THROTTLE_BASE_MS = 30_000;
const THROTTLE_MAX_MS = 30 * 60_000;
const RETRY_BASE_MS = 15_000;
/** A full disk pauses downloads this long (PLAN §23); playback goes on. */
const NO_SPACE_PAUSE_MS = 10 * 60_000;
/** Progress notifications per job at most this often. */
const PROGRESS_EVERY_MS = 1000;
/** Share of the progress bar the download takes; tagging and the move fill the rest. */
const DOWNLOAD_SHARE = 0.9;
const AUTO_LIKED_BATCH = 200;
/** Running jobs a crash left behind are stopped before they're retried; give them this long to die. */
const ORPHAN_KILL_WAIT_MS = 2000;

/** Runs jobs; the daemon's is the `download` worker, tests use an in-process one. */
export interface DownloadRunner {
  run(
    job: DownloadJob,
    on: {
      progress: (p: DownloadEvents["progress"]) => void;
      spawned: (pid: number) => void;
    },
  ): Promise<DownloadDone>;
  cancel(jobId: number): void;
  close(): Promise<void>;
}

export interface DownloadTools {
  ytdlp: YtdlpBinary;
  ffmpeg: string;
  ffprobe: string | null;
}

export interface DownloadServiceOptions {
  db: Database;
  log: Logger;
  config: Pick<Config, "library" | "downloads">;
  /** Expanded `library.root`. */
  libraryRoot: string;
  partialDir: string;
  artDir: string;
  ytdlpCacheDir?: string;
  resolver: Pick<Resolver, "videoCandidates" | "confirmVideo" | "dropVideo">;
  /** yt-dlp and ffmpeg; throws `DEPENDENCY_MISSING` when one is absent. */
  tools: () => Promise<DownloadTools>;
  runner: DownloadRunner;
  /** Offline, queued jobs wait (without using up attempts) and go on once the internet is back. */
  network?: Network | null;
  emit: <T extends "download.progress" | "toast" | "library.changed">(
    topic: T,
    params: Notifications[T],
  ) => void;
  /** Lyrics for embedding (LRCLIB); injected for tests. */
  fetchLyrics?: typeof fetchLyrics;
  /** Stops the yt-dlp a crashed daemon left behind (its process group); injected for tests. */
  killOrphan?: (pid: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

interface Live {
  row: DownloadRow;
  phase: DownloadPhase;
  progress: number;
  speedBps: number | null;
  etaS: number | null;
  sentAt: number;
}

export class DownloadService {
  readonly #o: DownloadServiceOptions;
  readonly #now: () => number;
  readonly #live = new Map<number, Live>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #pausedUntil = 0;
  #throttles = 0;
  #closed = false;
  #started = false;
  /** Settles when every running job settled (for close and tests). */
  #running = new Set<Promise<void>>();
  readonly #unsubscribe: (() => void) | undefined;

  constructor(opts: DownloadServiceOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#unsubscribe = opts.network?.onChange((online) => {
      if (online) this.#pump();
    });
  }

  /** Requeue what a previous daemon left running, then start working through the queue. */
  async start(): Promise<void> {
    const { db, log } = this.#o;
    const orphans = orphanedDownloads(db);
    for (const o of orphans) {
      if (o.pid !== null)
        await (this.#o.killOrphan ?? ((pid) => killOrphanYtdlp(pid, this.#o.partialDir)))(o.pid);
      requeueDownload(db, o.id, { nextAt: null, refund: true }, this.#now());
    }
    if (orphans.length > 0)
      log.info("resuming downloads a previous daemon left running", { jobs: orphans.length });
    this.#started = true;
    this.#pump();
  }

  enqueue(trackIds: number[], format?: DownloadFormat): DownloadEnqueueView {
    if (trackIds.length === 0) return { ids: [], skipped: { downloaded: 0, active: 0 } };
    const r = enqueueDownloads(
      this.#o.db,
      trackIds,
      format ?? this.#o.config.library.format,
      this.#now(),
    );
    for (const id of r.ids) this.#notify(id);
    this.#pump();
    return r;
  }

  /** `library.auto_download_liked`: queue liked tracks that never had a job. */
  enqueueLiked(): number {
    if (!this.#o.config.library.auto_download_liked) return 0;
    const ids = likedWithoutDownload(this.#o.db, AUTO_LIKED_BATCH);
    const r = this.enqueue(ids);
    if (r.ids.length > 0)
      this.#o.log.info("queued liked tracks for download", { jobs: r.ids.length });
    return r.ids.length;
  }

  list(o: { status?: DownloadStatus[]; limit?: number }): DownloadListView {
    const { db } = this.#o;
    const rows = listDownloads(db, o);
    const tracks = trackInfoMap(
      db,
      rows.map((r) => r.trackId),
    );
    return {
      jobs: rows.map((r) => ({ ...this.#view(r), track: tracks.get(r.trackId) ?? null })),
      counts: downloadCounts(db),
    };
  }

  cancel(ids: number[] | null): { changed: number } {
    const r = cancelDownloads(this.#o.db, ids, this.#now());
    for (const id of r.running) this.#o.runner.cancel(id);
    for (const id of r.ids) this.#notify(id);
    this.#pump();
    return { changed: r.ids.length };
  }

  retry(ids: number[] | null): { changed: number } {
    const changed = retryDownloads(this.#o.db, ids, this.#now());
    for (const id of changed) this.#notify(id);
    this.#pump();
    return { changed: changed.length };
  }

  /** Stop: running jobs go back to the queue (their `.part` stays for the next start). */
  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribe?.();
    clearTimeout(this.#timer);
    for (const id of this.#live.keys()) this.#o.runner.cancel(id);
    await Promise.allSettled([...this.#running]);
    await this.#o.runner.close();
  }

  /** Resolves when no job runs (tests). */
  async idle(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled([...this.#running]);
  }

  // ── scheduling ─────────────────────────────────────────────────────────────

  #pump(): void {
    if (this.#closed || !this.#started) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    // The network listener pumps again once it's back.
    if (this.#o.network?.online === false) return;
    const now = this.#now();
    if (now < this.#pausedUntil) {
      this.#wake(this.#pausedUntil);
      return;
    }
    while (this.#live.size < this.#o.config.downloads.concurrency) {
      const row = claimNext(this.#o.db, now);
      if (!row) break;
      this.#begin(row);
    }
    const next = nextWakeAt(this.#o.db, now);
    if (next !== null) this.#wake(next);
  }

  #wake(at: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#pump(), Math.max(0, at - this.#now()) + 5);
    // A pending retry must not keep the daemon alive on its own.
    this.#timer.unref?.();
  }

  #begin(row: DownloadRow): void {
    const live: Live = {
      row,
      phase: "download",
      progress: 0,
      speedBps: null,
      etaS: null,
      sentAt: 0,
    };
    this.#live.set(row.id, live);
    this.#notify(row.id);
    const p = this.#execute(live)
      .catch((e: unknown) => this.#failed(live, e))
      .finally(() => {
        this.#live.delete(row.id);
        this.#running.delete(p);
        this.#pump();
      });
    this.#running.add(p);
  }

  async #execute(live: Live): Promise<void> {
    const { db, log } = this.#o;
    const { row } = live;
    const track = getTracks(db, [row.trackId])[0];
    if (!track) throw new RpcError(RpcCode.NOT_FOUND, "the track is no longer in the catalog");
    const [tools, candidates, lyrics] = await Promise.all([
      this.#o.tools(),
      this.#o.resolver.videoCandidates(track.id),
      this.#lyrics(track),
    ]);
    let lastUnavailable: unknown = null;
    for (const c of candidates) {
      if (this.#status(row.id) !== "running") return;
      setDownloadVideo(db, row.id, c.videoId, this.#now());
      row.videoId = c.videoId;
      try {
        const done = await this.#o.runner.run(this.#job(row, track, c.videoId, tools, lyrics), {
          progress: (p) => this.#progress(live, p),
          spawned: (pid) => setDownloadPid(db, row.id, pid),
        });
        this.#o.resolver.confirmVideo(track.id, c);
        this.#finished(live, track, done);
        return;
      } catch (e) {
        if (kindOf(e) !== "unavailable") throw e;
        lastUnavailable = e;
        log.info("video unavailable; trying the next candidate", {
          track: track.id,
          video: c.videoId,
        });
        // A fresh candidate was never linked; a dead automatic link goes.
        if (c.automatic && !c.match) this.#o.resolver.dropVideo(c.videoId);
      }
    }
    throw lastUnavailable ?? new RpcError(RpcCode.NOT_FOUND, "no YouTube Music video to download");
  }

  #job(
    row: DownloadRow,
    t: TrackView,
    videoId: string,
    tools: DownloadTools,
    lyrics: string | null,
  ): DownloadJob {
    const { config, db } = this.#o;
    const artist = t.artists.join(", ") || "";
    const tags: TrackTags = {
      title: t.title,
      artists: t.artists,
      album: t.album,
      albumArtist: t.albumArtist,
      year: t.year,
      trackNo: t.trackNo,
      discNo: t.discNo,
      isrc: t.isrc,
    };
    const coverUrl =
      t.albumId === null
        ? null
        : (db
            .query<{ art_url: string | null }, [number]>("SELECT art_url FROM albums WHERE id = ?")
            .get(t.albumId)?.art_url ?? null);
    return {
      jobId: row.id,
      videoId,
      format: row.format,
      quality: config.downloads.quality,
      ytdlp: tools.ytdlp,
      ffmpeg: tools.ffmpeg,
      ffprobe: tools.ffprobe,
      partialDir: this.#o.partialDir,
      artDir: this.#o.artDir,
      coverUrl,
      tags,
      lyrics,
      libraryRoot: this.#o.libraryRoot,
      relPath: renderTemplate(
        config.library.template,
        {
          title: t.title,
          artist,
          albumArtist: t.albumArtist ?? t.artists[0] ?? "",
          album: t.album ?? "",
          year: t.year,
          track: t.trackNo,
          disc: t.discNo,
        },
        row.format,
      ),
      ...(this.#o.ytdlpCacheDir ? { ytdlpCacheDir: this.#o.ytdlpCacheDir } : {}),
    };
  }

  /** Synced lyrics when known, else plain; a lookup failure never fails the download. */
  async #lyrics(t: TrackView): Promise<string | null> {
    if (!this.#o.config.library.embed_lyrics) return null;
    const { db, log } = this.#o;
    const now = this.#now();
    let row = getLyrics(db, t.id);
    if (lyricsStale(row, now)) {
      try {
        const found = await (this.#o.fetchLyrics ?? fetchLyrics)(
          { title: t.title, artist: t.artists[0] ?? "", album: t.album, durationMs: t.durationMs },
          { userAgent: LRCLIB_USER_AGENT },
        );
        putLyrics(db, t.id, found, now);
        row = getLyrics(db, t.id);
      } catch (e) {
        log.debug("lyrics lookup failed", { track: t.id, error: String(e) });
      }
    }
    return row?.synced ?? row?.plain ?? null;
  }

  #progress(live: Live, p: DownloadEvents["progress"]): void {
    live.phase = p.phase;
    if (p.phase === "download") {
      if (p.percent !== null) live.progress = (p.percent / 100) * DOWNLOAD_SHARE;
      live.speedBps = p.speedBps;
      live.etaS = p.etaS;
    } else {
      live.progress = DOWNLOAD_SHARE;
      live.speedBps = null;
      live.etaS = null;
    }
    const now = this.#now();
    if (now - live.sentAt < PROGRESS_EVERY_MS && p.phase === "download") return;
    live.sentAt = now;
    this.#notify(live.row.id);
  }

  #finished(live: Live, t: TrackView, done: DownloadDone): void {
    const { db, log } = this.#o;
    const now = this.#now();
    db.transaction(() => {
      addOwnedFile(db, {
        trackId: t.id,
        path: done.path,
        format: live.row.format,
        bitrate: done.bitrate,
        size: done.size,
        mtimeMs: done.mtimeMs,
        quickHash: done.quickHash,
        rgTrackGain: done.gainDb,
      });
      finishDownload(db, live.row.id, done.path, now);
    })();
    this.#throttles = 0;
    log.info("downloaded", { track: t.id, path: done.path });
    this.#notify(live.row.id);
    this.#o.emit("library.changed", { kind: "download", ids: [t.id] });
  }

  async #failed(live: Live, e: unknown): Promise<void> {
    const { db, log } = this.#o;
    const id = live.row.id;
    const kind = kindOf(e);
    // Asked first: the job may be canceled or the daemon closing while the probe runs.
    const outage = this.#status(id) === "running" && !this.#closed && (await this.#outage(e, kind));
    const status = this.#status(id);
    if (status !== "running") {
      // Canceled by the user: drop what it downloaded so far.
      if (status === "canceled" && live.row.videoId) void this.#dropPartials(live.row.videoId);
      return;
    }
    if (this.#closed) {
      requeueDownload(db, id, { nextAt: null, refund: true }, this.#now());
      return;
    }
    if (outage) {
      // The job isn't at fault: it waits for the internet with its attempt given back.
      requeueDownload(
        db,
        id,
        { nextAt: null, error: "waiting for the internet connection", refund: true },
        this.#now(),
      );
      log.info("no internet connection; the download waits", { job: id });
      this.#notify(id);
      return;
    }
    const now = this.#now();
    const message = e instanceof Error ? e.message : String(e);
    if (kind === "rate-limited" || kind === "bot-check") {
      const retryAfter = e instanceof WorkerError ? e.retryAfterMs : undefined;
      const wait =
        retryAfter ?? this.#backoff(THROTTLE_BASE_MS, this.#throttles++, THROTTLE_MAX_MS);
      this.#pausedUntil = Math.max(this.#pausedUntil, now + wait);
      requeueDownload(db, id, { nextAt: this.#pausedUntil, error: message, refund: true }, now);
      log.warn("YouTube is throttling downloads; pausing them", {
        seconds: Math.round(wait / 1000),
        error: message,
      });
      if (this.#throttles === 1)
        this.#o.emit("toast", {
          level: "warn",
          text: `downloads paused for ${Math.round(wait / 1000)} s: YouTube is rate-limiting`,
        });
    } else if (kind === "no-space") {
      this.#pausedUntil = now + NO_SPACE_PAUSE_MS;
      requeueDownload(db, id, { nextAt: this.#pausedUntil, error: message, refund: true }, now);
      this.#o.emit("toast", { level: "error", text: "disk full: downloads paused for 10 min" });
    } else if (permanent(e, kind) || live.row.attempts >= MAX_ATTEMPTS) {
      failDownload(db, id, message, now);
      log.warn("download failed", { job: id, track: live.row.trackId, error: message });
    } else {
      const nextAt = now + this.#backoff(RETRY_BASE_MS, live.row.attempts - 1, THROTTLE_MAX_MS);
      requeueDownload(db, id, { nextAt, error: message }, now);
      log.info("download failed; retrying", {
        job: id,
        attempt: live.row.attempts,
        error: message,
      });
    }
    this.#notify(id);
  }

  /** The failure was the internet going away (asks the network monitor when it could be). */
  async #outage(e: unknown, kind: string | undefined): Promise<boolean> {
    if (isOfflineError(e)) return true;
    const net = this.#o.network;
    if (!net || permanent(e, kind)) return false;
    if (kind === "rate-limited" || kind === "bot-check" || kind === "no-space") return false;
    return !(await net.suspect(e));
  }

  /** Exponential backoff with full jitter (PLAN §23). */
  #backoff(base: number, n: number, max: number): number {
    const cap = Math.min(max, base * 2 ** Math.max(0, n));
    return Math.max(1000, Math.round((this.#o.random ?? Math.random)() * cap));
  }

  async #dropPartials(videoId: string): Promise<void> {
    try {
      const dir = this.#o.partialDir;
      for (const f of await readdir(dir))
        if (f.startsWith(`${videoId}.`)) await rm(join(dir, f), { force: true });
    } catch {
      // Nothing to clean.
    }
  }

  #status(id: number): DownloadStatus | null {
    return getDownload(this.#o.db, id)?.status ?? null;
  }

  #view(r: DownloadRow): Omit<DownloadView, "track"> {
    const live = this.#live.get(r.id);
    const running = r.status === "running" && live;
    return {
      id: r.id,
      trackId: r.trackId,
      status: r.status,
      format: r.format,
      progress: running ? live.progress : r.progress,
      speedBps: running ? live.speedBps : null,
      etaS: running ? live.etaS : null,
      attempts: r.attempts,
      error: r.error,
      path: r.path,
      nextAt: r.nextAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  #notify(id: number): void {
    const r = getDownload(this.#o.db, id);
    if (r) this.#o.emit("download.progress", this.#view(r));
  }
}

function kindOf(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const k = (e as { kind?: unknown }).kind;
  return typeof k === "string" ? k : undefined;
}

/** Failures another attempt can't fix. */
function permanent(e: unknown, kind: string | undefined): boolean {
  if (e instanceof RpcError)
    return (
      e.code === RpcCode.NOT_FOUND ||
      e.code === RpcCode.DEPENDENCY_MISSING ||
      e.code === RpcCode.UNSUPPORTED
    );
  return kind === "unavailable";
}

/**
 * Kill the process group of a yt-dlp a crashed daemon started. The pid may have been reused since (a reboot, a long
 * downtime): only kill it when it still is a yt-dlp writing into our partial dir (Linux `/proc`; elsewhere the
 * requeued job's yt-dlp just resumes next to it).
 */
async function killOrphanYtdlp(pid: number, partialDir: string): Promise<void> {
  const cmdline = `/proc/${pid}/cmdline`;
  if (!existsSync(cmdline)) return;
  try {
    const argv = readFileSync(cmdline, "utf8");
    if (!argv.includes("yt-dlp") || !argv.includes(partialDir)) return;
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  }
  const until = Date.now() + ORPHAN_KILL_WAIT_MS;
  while (existsSync(cmdline) && Date.now() < until) await Bun.sleep(50);
}

const spawnDownloadWorker = (): Worker =>
  new Worker(new URL("../workers/download.ts", import.meta.url));

const RESTART_WINDOW_MS = 5 * 60_000;
const MAX_RESTARTS = 5;

/** The `download` worker, restarted when it dies (at most 5 times per 5 minutes, PLAN §12). */
export class WorkerDownloadRunner implements DownloadRunner {
  readonly #log: Logger;
  readonly #spawnWorker: () => Worker | (RpcPort & { terminate(): void; unref?(): void });
  #worker: (RpcPort & { terminate(): void }) | null = null;
  #client: WorkerClient<DownloadApi, DownloadEvents> | null = null;
  #restarts: number[] = [];
  #closed = false;
  readonly #handlers = new Map<
    number,
    {
      progress: (p: DownloadEvents["progress"]) => void;
      spawned: (pid: number) => void;
    }
  >();

  constructor(opts: { log: Logger; spawn?: () => Worker }) {
    this.#log = opts.log;
    this.#spawnWorker = opts.spawn ?? spawnDownloadWorker;
  }

  #spawn(): WorkerClient<DownloadApi, DownloadEvents> {
    if (this.#client && this.#worker) return this.#client;
    const now = Date.now();
    this.#restarts = this.#restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.#restarts.length >= MAX_RESTARTS)
      throw new RpcError(
        RpcCode.PROVIDER_ERROR,
        "downloads are unavailable: the download worker keeps crashing (see wv daemon logs)",
      );
    const worker = this.#spawnWorker();
    const client = createWorkerClient<DownloadApi, DownloadEvents>(worker);
    client.onEvent((e) => {
      if (e.event === "log") this.#log[e.data.level](e.data.msg, e.data.fields);
      else if (e.event === "progress") this.#handlers.get(e.data.jobId)?.progress(e.data);
      else if (e.event === "spawned") this.#handlers.get(e.data.jobId)?.spawned(e.data.pid);
    });
    const dead = () => {
      if (this.#worker !== worker) return;
      this.#worker = null;
      this.#client = null;
      if (!this.#closed) {
        this.#restarts.push(Date.now());
        this.#log.warn("download worker exited; it restarts with the next job");
      }
    };
    worker.addEventListener("error", dead);
    worker.addEventListener("close", dead);
    (worker as { unref?: () => void }).unref?.();
    this.#worker = worker;
    this.#client = client;
    return client;
  }

  async run(
    job: DownloadJob,
    on: {
      progress: (p: DownloadEvents["progress"]) => void;
      spawned: (pid: number) => void;
    },
  ): Promise<DownloadDone> {
    if (this.#closed) throw new RpcError(RpcCode.BUSY, "the daemon is shutting down");
    this.#handlers.set(job.jobId, on);
    try {
      return await this.#spawn().call("run", job);
    } finally {
      this.#handlers.delete(job.jobId);
    }
  }

  cancel(jobId: number): void {
    this.#client?.call("cancel", { jobId }).catch(() => {});
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#worker?.terminate();
    this.#worker = null;
    this.#client = null;
  }
}
