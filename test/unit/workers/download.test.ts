import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { WorkerDownloadRunner } from "../../../src/daemon/downloads.ts";
import type { DownloadJob } from "../../../src/workers/download.ts";

/** The real `download` worker end to end: fake yt-dlp (real opus bytes) → real ffmpeg → file in the library. */

const FAKE = join(import.meta.dir, "../../fakes/ytdlp-download.ts");
const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");

let root: string;
let server: ReturnType<typeof Bun.serve> | undefined;

async function sh(cmd: string[]) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0)
    throw new Error(`${cmd[0]} failed: ${await new Response(p.stderr).text()}`);
  return out;
}

function fakeBin(audio: string): string {
  const bin = join(root, "yt-dlp");
  writeFileSync(
    bin,
    `#!/bin/sh\nexport FAKE_YTDLP_AUDIO='${audio}'\nexec "${process.execPath}" "${FAKE}" "$@"\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function job(over: Partial<DownloadJob> = {}): DownloadJob {
  return {
    jobId: 1,
    videoId: "abcdefghijk",
    format: "opus",
    quality: "best",
    ytdlp: { bin: join(root, "yt-dlp"), runtime: { kind: "none" } },
    ffmpeg: ffmpeg!,
    ffprobe,
    partialDir: join(root, "partial"),
    artDir: join(root, "art"),
    coverUrl: null,
    tags: {
      title: "One More Time",
      artists: ["Daft Punk"],
      album: "Discovery",
      albumArtist: "Daft Punk",
      year: 2001,
      trackNo: 1,
      discNo: 1,
      isrc: "GBDUW0000053",
    },
    lyrics: "[00:01.00] One more time",
    libraryRoot: join(root, "Music"),
    relPath: "Daft Punk/Discovery (2001)/01 - One More Time.opus",
    ...over,
  };
}

describe.skipIf(!ffmpeg || !ffprobe)("download worker", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "wv-dlworker-"));
    const audio = join(root, "src.opus");
    await sh([
      ffmpeg!,
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-c:a",
      "libopus",
      audio,
    ]);
    const cover = join(root, "cover.png");
    await sh([
      ffmpeg!,
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=64x64",
      "-frames:v",
      "1",
      cover,
    ]);
    fakeBin(audio);
    server = Bun.serve({
      port: 0,
      fetch: () => new Response(Bun.file(cover), { headers: { "content-type": "image/png" } }),
    });
  });
  afterAll(() => {
    server?.stop(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("downloads, tags with cover, lyrics and ReplayGain, and moves the file into the library", async () => {
    const runner = new WorkerDownloadRunner({ log: nullLogger });
    const progress: string[] = [];
    let pid = 0;
    try {
      const done = await runner.run(job({ coverUrl: `http://localhost:${server!.port}/a.png` }), {
        progress: (p) => progress.push(p.phase),
        spawned: (p) => void (pid = p),
      });
      expect(done.path).toBe(
        join(root, "Music", "Daft Punk/Discovery (2001)/01 - One More Time.opus"),
      );
      expect(pid).toBeGreaterThan(0);
      expect(progress).toContain("download");
      expect(progress.at(-1)).toBe("tag");
      expect(done.gainDb).not.toBeNull();
      const probe = JSON.parse(
        await sh([
          ffprobe!,
          "-v",
          "error",
          "-show_format",
          "-show_streams",
          "-of",
          "json",
          done.path,
        ]),
      ) as {
        format: { tags?: Record<string, string> };
        streams: {
          codec_type: string;
          tags?: Record<string, string>;
          disposition?: { attached_pic?: number };
        }[];
      };
      // Ogg keeps Vorbis comments on the audio stream, not the container.
      const audio = probe.streams.find((s) => s.codec_type === "audio");
      const tags = Object.fromEntries(
        Object.entries({ ...probe.format.tags, ...audio?.tags }).map(([k, v]) => [
          k.toUpperCase(),
          v,
        ]),
      );
      expect(tags).toEqual(
        expect.objectContaining({
          TITLE: "One More Time",
          ARTIST: "Daft Punk",
          ALBUM: "Discovery",
          LYRICS: "[00:01.00] One more time",
        }),
      );
      expect(tags.REPLAYGAIN_TRACK_GAIN).toMatch(/dB$/);
      expect(probe.streams.some((s) => s.disposition?.attached_pic === 1)).toBe(true);
      // Nothing is left behind in the partial dir.
      expect(readdirSync(join(root, "partial"))).toEqual([]);
    } finally {
      await runner.close();
    }
  });

  test("a broken thumbnail (and no cover URL) still yields a tagged file, without a cover", async () => {
    const runner = new WorkerDownloadRunner({ log: nullLogger });
    try {
      const done = await runner.run(job({ jobId: 2 }), { progress: () => {}, spawned: () => {} });
      // The first test's file holds that name, so this one gets a free one next to it.
      expect(done.path.endsWith("01 - One More Time (2).opus")).toBe(true);
      expect(existsSync(done.path)).toBe(true);
    } finally {
      await runner.close();
    }
  });
});
