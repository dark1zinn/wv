import { mkdir } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { DownloadFormat } from "../ipc/protocol.ts";
import { type JsRuntime, ytdlpRuntimeArgs, ytdlpRuntimeEnv } from "./jsruntime.ts";
import { watchUrl, type YtdlpBinary, YtdlpError, ytdlpErrorFromStderr } from "./ytdlp.ts";

/** yt-dlp audio downloads for the library (PLAN §9.4). Retagging and the move into the library happen elsewhere. */

export type DownloadQuality = "best" | "160k" | "128k";

export interface DownloadProgress {
  /** 0–100; null while yt-dlp doesn't know the total size. */
  percent: number | null;
  speedBps: number | null;
  etaS: number | null;
}

export interface DownloadedFile {
  /** Absolute path of the extracted audio file. */
  file: string;
  /** yt-dlp's video thumbnail converted to JPEG, next to `file`: the cover of last resort. */
  thumbnail: string | null;
}

/** A whole download (fetch + extraction) that takes longer than this is treated as hung. */
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

const PROGRESS_MARK = "wvprog ";
const FILE_MARK = "wvfile ";

/**
 * Raw numbers instead of yt-dlp's `_percent_str`/`_speed_str`, which are padded, unit-suffixed and may carry
 * ANSI colours. Missing fields render as "NA"; the size falls back to the estimate when the server sends none.
 */
export const PROGRESS_TEMPLATE = `download:${PROGRESS_MARK}%(progress.downloaded_bytes)s %(progress.total_bytes,progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s`;

/**
 * Prefer the source codec that the target format can keep without transcoding, then a stream under the
 * quality cap; every chain ends in plain `bestaudio` so a download never fails only because of a preference.
 */
export function formatSelector(format: DownloadFormat, quality: DownloadQuality): string {
  const prefer = format === "opus" ? "[acodec=opus]" : format === "m4a" ? "[ext=m4a]" : "";
  const cap = quality === "best" ? "" : `[abr<=${quality.slice(0, -1)}]`;
  const chain = [
    ...(prefer && cap ? [`bestaudio${prefer}${cap}`] : []),
    ...(prefer ? [`bestaudio${prefer}`] : []),
    ...(cap ? [`bestaudio${cap}`] : []),
    "bestaudio",
  ];
  // Opus targets accept AAC before arbitrary audio, like streaming does (PLAN §6.5).
  if (format === "opus") chain.splice(chain.length - 1, 0, "bestaudio[ext=m4a]");
  return chain.join("/");
}

/** yt-dlp args for one audio download (PLAN §9.4). */
export function downloadArgs(o: {
  runtime: JsRuntime;
  videoId: string;
  format: DownloadFormat;
  quality: DownloadQuality;
  outDir: string;
  cacheDir?: string;
  cookiesFile?: string;
  ffmpeg?: string;
}): string[] {
  return [
    ...ytdlpRuntimeArgs(o.runtime),
    "-f",
    formatSelector(o.format, o.quality),
    "-x",
    "--audio-format",
    o.format,
    // Only matters when yt-dlp transcodes (an mp3 target, or a fallback source in another codec): `0` is the
    // best VBR setting (LAME V0 for mp3), a capped quality becomes that constant bitrate.
    "--audio-quality",
    o.quality === "best" ? "0" : `${o.quality.slice(0, -1)}K`,
    "--write-thumbnail",
    "--convert-thumbnails",
    "jpg",
    "--no-mtime",
    "--no-playlist",
    "--no-warnings",
    // `.part` files stay (yt-dlp's default) so a killed download resumes where it stopped.
    "--continue",
    "--newline",
    // `--print` implies `--quiet`, which would also hide the progress lines.
    "--progress",
    "--progress-template",
    PROGRESS_TEMPLATE,
    "--print",
    `after_move:${FILE_MARK}%(filepath)s`,
    "-o",
    `${o.outDir}/%(id)s.%(ext)s`,
    ...(o.ffmpeg ? ["--ffmpeg-location", o.ffmpeg] : []),
    ...(o.cookiesFile ? ["--cookies", o.cookiesFile] : []),
    ...(o.cacheDir ? ["--cache-dir", o.cacheDir] : []),
    "--",
    watchUrl(o.videoId),
  ];
}

/** yt-dlp renders unknown template fields as "NA"; anything non-numeric counts as unknown. */
function num(s: string | undefined): number | null {
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** One `PROGRESS_TEMPLATE` line → progress; null for any other line. */
export function parseProgressLine(line: string): DownloadProgress | null {
  if (!line.startsWith(PROGRESS_MARK)) return null;
  const [done, total, speed, eta] = line.slice(PROGRESS_MARK.length).trim().split(/\s+/);
  const d = num(done);
  const t = num(total);
  const e = num(eta);
  return {
    percent: d !== null && t ? Math.min(100, (d / t) * 100) : null,
    speedBps: num(speed),
    etaS: e === null ? null : Math.round(e),
  };
}

/**
 * Kill a download's whole process group (yt-dlp and the ffmpeg it runs). yt-dlp is started as a session
 * leader, so its pid is the group id; also used by the daemon for a download orphaned by a crash.
 * False when the group no longer exists.
 */
export function killDownloadGroup(pid: number): boolean {
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      onLine(buf.slice(0, nl).replace(/\r$/, ""));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
    }
  }
  if (buf) onLine(buf);
}

export interface DownloadOptions extends YtdlpBinary {
  videoId: string;
  format: DownloadFormat;
  quality: DownloadQuality;
  outDir: string;
  cacheDir?: string;
  cookiesFile?: string;
  ffmpeg?: string;
  signal?: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
  /** Called once yt-dlp runs; the pid is also its process group id (see `killDownloadGroup`). */
  onSpawn?: (pid: number) => void;
  timeoutMs?: number;
}

/**
 * Download one video's audio into `outDir` (resumes a `.part` left by an earlier, killed run). Aborting `signal`
 * kills yt-dlp's process group and rejects with `YtdlpError("canceled")`.
 */
export async function runDownload(o: DownloadOptions): Promise<DownloadedFile> {
  const canceled = () => new YtdlpError("canceled", `download of ${o.videoId} canceled`);
  if (o.signal?.aborted) throw canceled();
  await mkdir(o.outDir, { recursive: true });
  const argv = [
    o.bin,
    ...downloadArgs({
      runtime: o.runtime,
      videoId: o.videoId,
      format: o.format,
      quality: o.quality,
      outDir: o.outDir,
      ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
      ...(o.cookiesFile ? { cookiesFile: o.cookiesFile } : {}),
      ...(o.ffmpeg ? { ffmpeg: o.ffmpeg } : {}),
    }),
  ];
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...ytdlpRuntimeEnv(o.runtime) },
      // Own session and process group, so a cancel reaches ffmpeg too.
      detached: true,
    });
  } catch (e) {
    throw new YtdlpError("spawn", `can't run ${o.bin}: ${(e as Error).message}`);
  }
  o.onSpawn?.(proc.pid);

  let stopped: "canceled" | "timeout" | null = null;
  const stop = (why: "canceled" | "timeout") => {
    if (stopped || proc.exitCode !== null) return;
    stopped = why;
    killDownloadGroup(proc.pid);
  };
  const onAbort = () => stop("canceled");
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => stop("timeout"), o.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  try {
    let file: string | null = null;
    const [, stderr, code] = await Promise.all([
      readLines(proc.stdout, (line) => {
        if (line.startsWith(FILE_MARK)) file = line.slice(FILE_MARK.length);
        else {
          const p = parseProgressLine(line);
          if (p) o.onProgress?.(p);
        }
      }),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (stopped === "canceled") throw canceled();
    if (stopped === "timeout")
      throw new YtdlpError("timeout", `yt-dlp timed out downloading ${o.videoId}`);
    if (code !== 0) throw ytdlpErrorFromStderr(stderr, code);
    if (file === null) throw new YtdlpError("extractor", "yt-dlp reported no output file");
    const path = resolve(file);
    const thumb = `${path.slice(0, -extname(path).length || undefined)}.jpg`;
    return { file: path, thumbnail: (await Bun.file(thumb).exists()) ? thumb : null };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}
