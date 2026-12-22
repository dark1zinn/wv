import * as v from "valibot";
import type { AudioFormat } from "../providers/types.ts";
import { type JsRuntime, ytdlpRuntimeArgs, ytdlpRuntimeEnv } from "./jsruntime.ts";

/** yt-dlp stream URL resolution (PLAN §9.4). yt-dlp always runs as a separate process with an explicit JS runtime. */

/** Opus first, then AAC, then whatever audio exists (PLAN §6.5). */
export const STREAM_FORMAT = "bestaudio[acodec=opus]/bestaudio[ext=m4a]/bestaudio";

/** Used when the URL carries no `expire` parameter. YouTube URLs normally live ~6 h. */
const DEFAULT_TTL_MS = 3 * 60 * 60 * 1000;
const RESOLVE_TIMEOUT_MS = 45_000;

export interface YtdlpBinary {
  bin: string;
  runtime: JsRuntime;
}

export interface ResolvedStream {
  url: string;
  headers: Record<string, string>;
  /** Epoch ms. */
  expiresAt: number;
  format: AudioFormat;
  formatId: string;
  durationMs: number | null;
  /**
   * Epoch ms before which YouTube answers 403 for this URL (yt-dlp's `available_at`; recent player responses
   * activate their URLs a few seconds after extraction).
   */
  availableAt: number;
  /** Logged-in resolves: what yt-dlp saw of the account. */
  account?: "premium" | "free" | "signed-out";
}

export type YtdlpErrorKind =
  | "unavailable"
  | "rate-limited"
  | "bot-check"
  | "format"
  | "extractor"
  /** Extraction fails for one video after another: it's YouTube or yt-dlp, not the video. */
  | "broken"
  | "timeout"
  | "spawn"
  | "canceled";

export class YtdlpError extends Error {
  constructor(
    readonly kind: YtdlpErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "YtdlpError";
  }
}

export function watchUrl(videoId: string): string {
  return `https://music.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

export function streamArgs(o: {
  runtime: JsRuntime;
  format: string;
  videoId: string;
  cookiesFile?: string;
  /** yt-dlp keeps solved player challenges here; a persistent one saves seconds per first resolve. */
  cacheDir?: string;
}): string[] {
  return [
    ...ytdlpRuntimeArgs(o.runtime),
    "-f",
    o.format,
    "-J",
    "--no-playlist",
    "--no-progress",
    // With a login, a warning says that it's dead and only the debug output says that the account has Premium.
    ...(o.cookiesFile ? ["--cookies", o.cookiesFile, "-v"] : ["--no-warnings"]),
    ...(o.cacheDir ? ["--cache-dir", o.cacheDir] : []),
    "--",
    watchUrl(o.videoId),
  ];
}

const StreamJson = v.object({
  url: v.pipe(v.string(), v.url()),
  format_id: v.optional(v.string(), ""),
  acodec: v.optional(v.nullable(v.string())),
  abr: v.optional(v.nullable(v.number())),
  ext: v.optional(v.nullable(v.string())),
  duration: v.optional(v.nullable(v.number())),
  available_at: v.optional(v.nullable(v.number())),
  http_headers: v.optional(v.record(v.string(), v.string()), {}),
});

/** `-J` output for a single selected audio format → playable stream. */
export function parseStreamJson(json: unknown, now: number): ResolvedStream {
  const r = v.safeParse(StreamJson, json);
  if (!r.success)
    throw new YtdlpError("extractor", "yt-dlp returned no stream URL for the selected format");
  const j = r.output;
  const expire = Number(new URL(j.url).searchParams.get("expire"));
  const format: AudioFormat = {};
  if (j.acodec && j.acodec !== "none") format.codec = j.acodec;
  if (j.abr) format.bitrateKbps = Math.round(j.abr);
  if (j.ext) format.container = j.ext;
  return {
    url: j.url,
    headers: j.http_headers,
    expiresAt: Number.isFinite(expire) && expire > 0 ? expire * 1000 : now + DEFAULT_TTL_MS,
    format,
    formatId: j.format_id,
    durationMs: j.duration ? Math.round(j.duration * 1000) : null,
    availableAt: j.available_at ? j.available_at * 1000 : now,
  };
}

const ERROR_PATTERNS: [RegExp, YtdlpErrorKind][] = [
  [/HTTP Error 429|Too Many Requests/i, "rate-limited"],
  [/not a bot|confirm you.?re not a bot/i, "bot-check"],
  [
    /Video unavailable|Private video|has been removed|not available in your country|confirm your age|members-only|This video is not available/i,
    "unavailable",
  ],
  [/Requested format is not available/i, "format"],
];

/** The last `ERROR:` line of yt-dlp's stderr, classified. */
export function ytdlpErrorFromStderr(stderr: string, code: number): YtdlpError {
  const lines = stderr.split("\n").filter((l) => l.startsWith("ERROR:"));
  const line = (lines.at(-1) ?? stderr.trim().split("\n").at(-1) ?? "").replace(/^ERROR:\s*/, "");
  const message = line || `yt-dlp exited with code ${code}`;
  // Debug output may mention any of these without it being the error.
  const text = lines.length > 0 ? lines.join("\n") : stderr;
  for (const [re, kind] of ERROR_PATTERNS) if (re.test(text)) return new YtdlpError(kind, message);
  return new YtdlpError("extractor", message);
}

/** yt-dlp's debug line for a logged-in Premium account (extractor/youtube/_video.py). */
const PREMIUM_ACCOUNT = /Detected YouTube Premium subscription/;
/** Its warning when YouTube signed the cookies out (extractor/youtube/_base.py). */
const DEAD_LOGIN = /account cookies are no longer valid/;

export interface ResolveOptions extends YtdlpBinary {
  videoId: string;
  format?: string;
  cookiesFile?: string;
  cacheDir?: string;
  timeoutMs?: number;
  now?: () => number;
}

/** Run `yt-dlp -J` for one video and return its audio stream. */
export async function resolveStream(o: ResolveOptions): Promise<ResolvedStream> {
  const now = o.now ?? Date.now;
  const argv = [
    o.bin,
    ...streamArgs({
      runtime: o.runtime,
      format: o.format ?? STREAM_FORMAT,
      videoId: o.videoId,
      ...(o.cookiesFile ? { cookiesFile: o.cookiesFile } : {}),
      ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
    }),
  ];
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...ytdlpRuntimeEnv(o.runtime) },
      timeout: o.timeoutMs ?? RESOLVE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
  } catch (e) {
    throw new YtdlpError("spawn", `can't run ${o.bin}: ${(e as Error).message}`);
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode === "SIGKILL")
    throw new YtdlpError("timeout", `yt-dlp timed out resolving ${o.videoId}`);
  if (code !== 0) throw ytdlpErrorFromStderr(stderr, code);
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    throw new YtdlpError("extractor", "yt-dlp printed invalid JSON");
  }
  const stream = parseStreamJson(json, now());
  if (!o.cookiesFile) return stream;
  const account = DEAD_LOGIN.test(stderr)
    ? "signed-out"
    : PREMIUM_ACCOUNT.test(stderr)
      ? "premium"
      : "free";
  return { ...stream, account };
}
