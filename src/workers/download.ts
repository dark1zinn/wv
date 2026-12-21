/**
 * `download` worker (PLAN §9.4, §12): one job = yt-dlp download → cover art → ReplayGain → retag → atomic move into
 * the library. Jobs run concurrently here (the heavy lifting happens in yt-dlp and ffmpeg processes); the daemon
 * decides which jobs run and writes every result to SQLite.
 */
import { existsSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { cachedArt, largeArtUrl } from "../core/art.ts";
import { quickHash } from "../core/hash.ts";
import { freePath, moveAtomic } from "../core/library-path.ts";
import type { Logger } from "../core/log.ts";
import type { DownloadFormat } from "../ipc/protocol.ts";
import { type DownloadProgress, runDownload } from "../tools/download.ts";
import { FfmpegError, measureReplayGain, retag, type TrackTags } from "../tools/ffmpeg.ts";
import type { YtdlpBinary } from "../tools/ytdlp.ts";
import { type Emit, type LogEvent, serveWorker, workerLogger } from "./rpc.ts";

export interface DownloadJob {
  jobId: number;
  videoId: string;
  format: DownloadFormat;
  quality: "best" | "160k" | "128k";
  ytdlp: YtdlpBinary;
  ffmpeg: string;
  ffprobe: string | null;
  /** In-progress downloads (`~/.cache/wv/partial`); a killed run's `.part` there is resumed. */
  partialDir: string;
  ytdlpCacheDir?: string;
  artDir: string;
  /** Canonical cover (normally Spotify's 640 px art); yt-dlp's thumbnail is the fallback. */
  coverUrl: string | null;
  tags: TrackTags;
  lyrics: string | null;
  libraryRoot: string;
  /** `library.template` rendered for this track, extension included. */
  relPath: string;
}

export interface DownloadDone {
  path: string;
  size: number;
  mtimeMs: number;
  quickHash: string;
  bitrate: number | null;
  gainDb: number | null;
}

export type DownloadApi = {
  run: { params: DownloadJob; result: DownloadDone };
  cancel: { params: { jobId: number }; result: void };
};

export type DownloadPhase = "download" | "tag";
export type DownloadEvents = LogEvent & {
  progress: { jobId: number; phase: DownloadPhase } & DownloadProgress;
  spawned: { jobId: number; pid: number };
};

/** Two jobs finishing together must not pick the same free name. */
let placing: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = placing.then(fn, fn);
  placing = run.catch(() => {});
  return run;
}

export async function runJob(
  job: DownloadJob,
  emit: Emit<DownloadEvents>,
  signal: AbortSignal,
  log: Logger,
): Promise<DownloadDone> {
  const { jobId } = job;
  const got = await runDownload({
    ...job.ytdlp,
    videoId: job.videoId,
    format: job.format,
    quality: job.quality,
    outDir: job.partialDir,
    ffmpeg: job.ffmpeg,
    signal,
    onProgress: (p) => emit("progress", { jobId, phase: "download", ...p }),
    onSpawn: (pid) => emit("spawned", { jobId, pid }),
    ...(job.ytdlpCacheDir ? { cacheDir: job.ytdlpCacheDir } : {}),
  });
  const tagged = join(
    dirname(got.file),
    `${basename(got.file, extname(got.file))}.wv-tagged${extname(got.file)}`,
  );
  try {
    emit("progress", { jobId, phase: "tag", percent: null, speedBps: null, etaS: null });
    let cover: string | null = null;
    if (job.coverUrl) {
      try {
        cover = await cachedArt(largeArtUrl(job.coverUrl), { artDir: job.artDir, signal });
      } catch (e) {
        log.debug("cover art unavailable; using the video thumbnail", { error: String(e) });
      }
    }
    cover ??= got.thumbnail;
    let gain: { gainDb: number; peak: number } | null = null;
    try {
      gain = await measureReplayGain({ ffmpeg: job.ffmpeg, file: got.file, signal });
    } catch (e) {
      if (signal.aborted) throw e;
      log.warn("ReplayGain failed; tagging without it", { error: String(e) });
    }
    const tag = (withCover: string | null) =>
      retag({
        ffmpeg: job.ffmpeg,
        input: got.file,
        output: tagged,
        format: job.format,
        tags: job.tags,
        cover: withCover,
        lyrics: job.lyrics,
        replayGain: gain,
        signal,
      });
    try {
      await tag(cover);
    } catch (e) {
      // A broken thumbnail or art file mustn't cost the download: tag it without a cover.
      if (!cover || signal.aborted || !(e instanceof FfmpegError) || e.kind !== "failed") throw e;
      log.warn("tagging with the cover failed; tagging without it", { error: e.message });
      await tag(null);
    }
    signal.throwIfAborted();
    const path = await serialized(async () => {
      const dest = join(job.libraryRoot, freePath(job.libraryRoot, job.relPath, existsSync));
      await moveAtomic(tagged, dest);
      return dest;
    });
    const st = await stat(path);
    const seconds = await durationSeconds(job, path);
    return {
      path,
      size: st.size,
      mtimeMs: st.mtimeMs,
      quickHash: await quickHash(path, st.size),
      bitrate: seconds ? Math.round((st.size * 8) / seconds) : null,
      gainDb: gain?.gainDb ?? null,
    };
  } finally {
    await Promise.all(
      [got.file, got.thumbnail, tagged].map((f) => (f ? rm(f, { force: true }) : undefined)),
    );
  }
}

/** Container duration; it only feeds the stored bitrate, so failures just drop that. */
async function durationSeconds(job: DownloadJob, path: string): Promise<number | null> {
  if (!job.ffprobe) return null;
  try {
    const proc = Bun.spawn(
      [job.ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
      { stdout: "pipe", stderr: "ignore" },
    );
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const s = Number(out.trim());
    return Number.isFinite(s) && s > 0 ? s : null;
  } catch {
    return null;
  }
}

// Only when started as a worker; importing this module for its types must not hijack the main thread.
if (!Bun.isMainThread) {
  const running = new Map<number, AbortController>();
  serveWorker<DownloadApi, DownloadEvents>({
    run: async (job, emit): Promise<DownloadDone> => {
      const ac = new AbortController();
      running.set(job.jobId, ac);
      try {
        const log = workerLogger(emit, { worker: "download", job: job.jobId });
        return await runJob(job, emit, ac.signal, log);
      } finally {
        running.delete(job.jobId);
      }
    },
    cancel: ({ jobId }) => {
      running.get(jobId)?.abort();
    },
  });
}
