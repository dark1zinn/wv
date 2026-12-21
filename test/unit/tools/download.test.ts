import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DownloadOptions,
  type DownloadProgress,
  downloadArgs,
  parseProgressLine,
  PROGRESS_TEMPLATE,
  runDownload,
} from "../../../src/tools/download.ts";
import { STREAM_FORMAT, YtdlpError } from "../../../src/tools/ytdlp.ts";

const FAKE = join(import.meta.dir, "../../fakes/ytdlp-download.ts");
const NODE = { kind: "node", path: "/opt/node/bin/node", via: "node" } as const;

let root: string;
let outDir: string;
let runLog: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wv-download-"));
  outDir = join(root, "partial");
  runLog = join(root, "runs.log");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A yt-dlp wrapper with the fake's env switches baked in, so tests never touch `process.env`. */
function fakeBin(env: Record<string, string> = {}): string {
  const bin = join(root, `yt-dlp-${Math.random().toString(36).slice(2)}`);
  const vars = Object.entries({ FAKE_YTDLP_LOG: runLog, ...env })
    .map(([k, v]) => `export ${k}='${v.replaceAll("'", `'\\''`)}'\n`)
    .join("");
  writeFileSync(bin, `#!/bin/sh\n${vars}exec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function runs(): { argv: string[]; pid: number; resumedFrom: number }[] {
  if (!existsSync(runLog)) return [];
  return readFileSync(runLog, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
}

function download(bin: string, extra: Partial<DownloadOptions> = {}) {
  return runDownload({
    bin,
    runtime: { kind: "none" },
    videoId: "abcdefghijk",
    format: "opus",
    quality: "best",
    outDir,
    ...extra,
  });
}

async function ytdlpError(p: Promise<unknown>): Promise<YtdlpError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof YtdlpError) return e;
    throw e;
  }
  throw new Error("expected a YtdlpError");
}

/** Live and not a zombie: a killed child whose parent died too lingers as one until init reaps it. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] !== "Z";
  } catch {
    return false;
  }
}

/** Polls: the kernel and init deliver and reap asynchronously, and no event announces an unrelated pid's death. */
async function died(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(20);
  return !alive(pid);
}

const arg = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("downloadArgs", () => {
  const base = { runtime: NODE, videoId: "-abc123def4", outDir: "/lib/partial" } as const;

  test("opus at best quality keeps YouTube's opus stream and extracts without a cap", () => {
    const args = downloadArgs({ ...base, format: "opus", quality: "best" });
    expect(args.slice(0, 3)).toEqual([
      "--no-js-runtimes",
      "--js-runtimes",
      "node:/opt/node/bin/node",
    ]);
    expect(arg(args, "-f")).toBe(STREAM_FORMAT);
    expect(args).toContain("-x");
    expect(arg(args, "--audio-format")).toBe("opus");
    expect(arg(args, "--audio-quality")).toBe("0");
    expect(arg(args, "--convert-thumbnails")).toBe("jpg");
    for (const flag of [
      "--write-thumbnail",
      "--no-mtime",
      "--no-playlist",
      "--continue",
      "--newline",
    ])
      expect(args).toContain(flag);
    // `.part` files must survive a kill so the next run resumes.
    expect(args).not.toContain("--no-part");
    expect(args).not.toContain("--no-continue");
    // `--print` implies `--quiet`; without `--progress` no progress line would appear.
    expect(args).toContain("--progress");
    expect(arg(args, "--progress-template")).toBe(PROGRESS_TEMPLATE);
    expect(arg(args, "--print")).toBe("after_move:wvfile %(filepath)s");
    expect(arg(args, "-o")).toBe("/lib/partial/%(id)s.%(ext)s");
    expect(args).not.toContain("--cookies");
    expect(args).not.toContain("--ffmpeg-location");
    expect(args.slice(-2)).toEqual(["--", "https://music.youtube.com/watch?v=-abc123def4"]);
  });

  test("a capped quality prefers capped streams but always falls back to plain bestaudio", () => {
    const opus = downloadArgs({ ...base, format: "opus", quality: "160k" });
    expect(arg(opus, "-f")).toBe(
      "bestaudio[acodec=opus][abr<=160]/bestaudio[acodec=opus]/bestaudio[abr<=160]/bestaudio[ext=m4a]/bestaudio",
    );
    expect(arg(opus, "--audio-quality")).toBe("160K");
    const m4a = downloadArgs({ ...base, format: "m4a", quality: "128k" });
    expect(arg(m4a, "-f")).toBe(
      "bestaudio[ext=m4a][abr<=128]/bestaudio[ext=m4a]/bestaudio[abr<=128]/bestaudio",
    );
    expect(arg(m4a, "--audio-format")).toBe("m4a");
    expect(arg(downloadArgs({ ...base, format: "m4a", quality: "best" }), "-f")).toBe(
      "bestaudio[ext=m4a]/bestaudio",
    );
  });

  test("mp3 transcodes from the best source: V0 at best, the capped bitrate otherwise", () => {
    const best = downloadArgs({ ...base, format: "mp3", quality: "best" });
    expect(arg(best, "-f")).toBe("bestaudio");
    expect(arg(best, "--audio-quality")).toBe("0");
    const capped = downloadArgs({ ...base, format: "mp3", quality: "128k" });
    expect(arg(capped, "-f")).toBe("bestaudio[abr<=128]/bestaudio");
    expect(arg(capped, "--audio-quality")).toBe("128K");
  });

  test("optional ffmpeg, cookies and cache dir come before the URL", () => {
    const args = downloadArgs({
      ...base,
      format: "opus",
      quality: "best",
      ffmpeg: "/usr/bin/ffmpeg",
      cookiesFile: "/run/wv/cookies.txt",
      cacheDir: "/cache/yt-dlp",
    });
    expect(arg(args, "--ffmpeg-location")).toBe("/usr/bin/ffmpeg");
    expect(arg(args, "--cookies")).toBe("/run/wv/cookies.txt");
    expect(arg(args, "--cache-dir")).toBe("/cache/yt-dlp");
    expect(args.at(-2)).toBe("--");
  });
});

describe("parseProgressLine", () => {
  test("raw byte counts become a percentage", () => {
    expect(parseProgressLine("wvprog 1716878 3433756 421281.73 4")).toEqual({
      percent: 50,
      speedBps: 421281.73,
      etaS: 4,
    });
  });

  test("unknown values from yt-dlp or a fractional eta stay usable", () => {
    expect(parseProgressLine("wvprog 1024 NA NA NA")).toEqual({
      percent: null,
      speedBps: null,
      etaS: null,
    });
    expect(parseProgressLine("wvprog N/A Unknown Unknown N/A")).toEqual({
      percent: null,
      speedBps: null,
      etaS: null,
    });
    expect(parseProgressLine("wvprog 10 0 None 2.6")).toEqual({
      percent: null,
      speedBps: null,
      etaS: 3,
    });
  });

  test("a size estimate below the downloaded bytes never reports more than 100%", () => {
    expect(parseProgressLine("wvprog 2000 1000.5 10 0")?.percent).toBe(100);
  });

  test("other output is not progress", () => {
    expect(parseProgressLine("[download] Resuming download at byte 1024")).toBeNull();
    expect(parseProgressLine("wvfile /lib/partial/x.opus")).toBeNull();
    expect(parseProgressLine("")).toBeNull();
  });
});

describe("runDownload", () => {
  test("returns the extracted file and its thumbnail, reporting progress up to 100%", async () => {
    const progress: DownloadProgress[] = [];
    let spawned = 0;
    const r = await download(fakeBin(), {
      onProgress: (p) => progress.push(p),
      onSpawn: (pid) => (spawned = pid),
    });
    expect(r).toEqual({
      file: join(outDir, "abcdefghijk.opus"),
      thumbnail: join(outDir, "abcdefghijk.jpg"),
    });
    expect(statSync(r.file).size).toBe(64 * 1024);
    expect(progress).toHaveLength(8);
    expect(progress[0]).toEqual({ percent: 12.5, speedBps: null, etaS: 7 });
    expect(progress.at(-1)).toEqual({ percent: 100, speedBps: 123456.78, etaS: 0 });
    expect(spawned).toBe(runs()[0]!.pid);
  });

  test("passes the chosen format to yt-dlp and finds no thumbnail when none was written", async () => {
    const r = await download(fakeBin({ FAKE_YTDLP_NO_THUMB: "1" }), { format: "m4a" });
    expect(r).toEqual({ file: join(outDir, "abcdefghijk.m4a"), thumbnail: null });
    expect(arg(runs()[0]!.argv, "--audio-format")).toBe("m4a");
  });

  test("a successful exit without the after_move print is an error, not a missing file later", async () => {
    const e = await ytdlpError(download(fakeBin({ FAKE_YTDLP_NO_PRINT: "1" })));
    expect(e.kind).toBe("extractor");
  });

  test("HTTP 429 is rate-limited", async () => {
    const e = await ytdlpError(
      download(
        fakeBin({
          FAKE_YTDLP_FAIL:
            "ERROR: unable to download video data: HTTP Error 429: Too Many Requests",
        }),
      ),
    );
    expect(e.kind).toBe("rate-limited");
    expect(e.message).toBe("unable to download video data: HTTP Error 429: Too Many Requests");
  });

  test("an unavailable video is unavailable", async () => {
    const e = await ytdlpError(
      download(
        fakeBin({
          FAKE_YTDLP_FAIL: "ERROR: [youtube] abcdefghijk: Video unavailable. This video is private",
          FAKE_YTDLP_EXIT: "2",
        }),
      ),
    );
    expect(e.kind).toBe("unavailable");
  });

  test("a missing binary is a spawn error", async () => {
    const e = await ytdlpError(download(join(root, "no-such-yt-dlp")));
    expect(e.kind).toBe("spawn");
  });

  test("an already aborted signal never starts yt-dlp", async () => {
    const e = await ytdlpError(download(fakeBin(), { signal: AbortSignal.abort() }));
    expect(e.kind).toBe("canceled");
    expect(runs()).toEqual([]);
  });

  test("cancel kills yt-dlp's whole process group, including the child it runs", async () => {
    const pidFile = join(root, "child.pid");
    const ac = new AbortController();
    let pid = 0;
    const e = await ytdlpError(
      download(fakeBin({ FAKE_YTDLP_DELAY_MS: "200", FAKE_YTDLP_CHILD_PIDFILE: pidFile }), {
        signal: ac.signal,
        onSpawn: (p) => (pid = p),
        onProgress: () => ac.abort(),
      }),
    );
    expect(e.kind).toBe("canceled");
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(await died(pid)).toBe(true);
    expect(await died(child)).toBe(true);
  });

  test("a hung download times out and is killed", async () => {
    let pid = 0;
    const e = await ytdlpError(
      download(fakeBin({ FAKE_YTDLP_DELAY_MS: "200" }), {
        timeoutMs: 300,
        onSpawn: (p) => (pid = p),
      }),
    );
    expect(e.kind).toBe("timeout");
    expect(await died(pid)).toBe(true);
  });

  test("a killed run's .part file is resumed by the next run", async () => {
    const ac = new AbortController();
    let seen = 0;
    await ytdlpError(
      download(fakeBin({ FAKE_YTDLP_DELAY_MS: "100" }), {
        signal: ac.signal,
        onProgress: () => {
          if (++seen === 2) ac.abort();
        },
      }),
    );
    const part = join(outDir, "abcdefghijk.webm.part");
    const partial = statSync(part).size;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(64 * 1024);

    const progress: DownloadProgress[] = [];
    const r = await download(fakeBin(), { onProgress: (p) => progress.push(p) });
    expect(runs()[1]!.resumedFrom).toBe(partial);
    expect(progress[0]!.percent).toBeGreaterThan(12.5);
    expect(readFileSync(r.file)).toEqual(
      Buffer.from(Array.from({ length: 64 * 1024 }, (_, i) => i % 251)),
    );
    expect(existsSync(part)).toBe(false);
  });
});
