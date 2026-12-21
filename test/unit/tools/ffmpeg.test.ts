import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FfmpegError,
  measureReplayGain,
  type RetagFormat,
  retag,
  type TrackTags,
} from "../../../src/tools/ffmpeg.ts";

const FFMPEG = Bun.which("ffmpeg");
const FFPROBE = Bun.which("ffprobe");
const ENCODER: Record<RetagFormat, string> = { opus: "libopus", m4a: "aac", mp3: "libmp3lame" };
const FORMATS: RetagFormat[] = ["opus", "m4a", "mp3"];

const TAGS: TrackTags = {
  title: "Under Pressure",
  artists: ["Queen", "David Bowie"],
  album: "Hot Space",
  albumArtist: "Queen",
  year: 1982,
  trackNo: 11,
  discNo: 1,
  isrc: "GBUM71029604",
};
// ffmetadata specials (= ; # \) and CRLF must survive the trip.
const LYRICS = "[00:01.00]Pressure = pushing; #down\r\n[00:05.00]Ça c'est \\ la fin";
const LYRICS_OUT = LYRICS.replace("\r\n", "\n");

let dir: string;

async function ff(...args: string[]): Promise<void> {
  const p = Bun.spawn(
    [FFMPEG as string, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args],
    {
      stderr: "pipe",
    },
  );
  if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
}

interface Probe {
  format: { duration: string; tags?: Record<string, string> };
  streams: {
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    disposition: { attached_pic: number };
    tags?: Record<string, string>;
  }[];
}

async function probe(file: string): Promise<{ p: Probe; tags: Record<string, string> }> {
  const out = await Bun.$`${FFPROBE} -v error -show_format -show_streams -of json ${file}`.text();
  const p = JSON.parse(out) as Probe;
  // Ogg keeps tags on the stream, mp4/mp3 on the container; key case differs per demuxer.
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...p.format.tags, ...p.streams[0]?.tags }))
    tags[k.toLowerCase()] = v;
  return { p, tags };
}

/** Raw bytes of the attached picture, as a player would extract them. */
async function picture(file: string): Promise<Buffer> {
  const out =
    await Bun.$`${FFMPEG} -nostdin -loglevel error -i ${file} -map 0:v:0 -c copy -f image2pipe -`.arrayBuffer();
  return Buffer.from(out);
}

describe.skipIf(!FFMPEG || !FFPROBE)("ffmpeg retag", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-ffmpeg-"));
    await ff("-f", "lavfi", "-i", "color=c=red:s=64x48", "-frames:v", "1", join(dir, "cover.jpg"));
    await ff(
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=32x16",
      "-frames:v",
      "1",
      join(dir, "cover.png"),
    );
    await ff("-f", "lavfi", "-i", "color=c=blue:s=16x16", "-frames:v", "1", join(dir, "junk.jpg"));
    // Noise doesn't compress: base64 of this is far beyond Linux's 128 KiB single-argument limit.
    await ff(
      "-f",
      "lavfi",
      "-i",
      "color=c=gray:s=400x400,noise=alls=100:allf=t",
      "-frames:v",
      "1",
      join(dir, "big.png"),
    );
    await ff(
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3",
      "-c:a",
      "pcm_s16le",
      join(dir, "sine.wav"),
    );
    await ff(
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=3,volume=8",
      "-c:a",
      "pcm_s16le",
      join(dir, "loud.wav"),
    );
    for (const f of FORMATS) {
      // Inputs carry tags, a picture and a chapter the way yt-dlp's --embed-* leave them; retag must drop all.
      const junkPic =
        f === "opus"
          ? []
          : [
              "-i",
              join(dir, "junk.jpg"),
              "-map",
              "0:a",
              "-map",
              "1:v",
              "-c:v",
              "copy",
              "-disposition:v",
              "attached_pic",
            ];
      await ff(
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=3",
        ...junkPic,
        "-c:a",
        ENCODER[f],
        "-metadata",
        "title=Junk Title",
        "-metadata",
        "comment=junk comment",
        "-metadata:s:a",
        "description=junk stream",
        join(dir, `in.${f}`),
      );
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const lyricsKey: Record<RetagFormat, string> = {
    opus: "lyrics",
    m4a: "lyrics",
    mp3: "lyrics-xxx",
  };
  const isrcKey: Record<RetagFormat, string> = { opus: "isrc", m4a: "isrc", mp3: "tsrc" };

  for (const format of FORMATS) {
    for (const cover of ["cover.jpg", "cover.png"]) {
      test(`${format} with ${cover}: tags, cover, lyrics and ReplayGain read back`, async () => {
        const input = join(dir, `in.${format}`);
        const output = join(dir, `out-${cover}.${format}.part`); // no telling extension: the muxer is explicit
        const replayGain = await measureReplayGain({ ffmpeg: FFMPEG as string, file: input });
        await retag({
          ffmpeg: FFMPEG as string,
          input,
          output,
          format,
          tags: TAGS,
          cover: join(dir, cover),
          lyrics: LYRICS,
          replayGain,
        });
        const before = await probe(input);
        const { p, tags } = await probe(output);
        expect(tags).toMatchObject({
          title: "Under Pressure",
          artist: "Queen; David Bowie",
          album_artist: "Queen",
          album: "Hot Space",
          date: "1982",
          track: "11",
          disc: "1",
          [isrcKey[format]]: "GBUM71029604",
          [lyricsKey[format]]: LYRICS_OUT,
          replaygain_track_gain: `${replayGain.gainDb >= 0 ? "+" : ""}${replayGain.gainDb.toFixed(2)} dB`,
          replaygain_track_peak: replayGain.peak.toFixed(6),
        });
        expect(tags.comment).toBeUndefined();
        expect(tags.description).toBeUndefined();

        const audio = p.streams.filter((s) => s.codec_type === "audio");
        expect(audio.map((s) => s.codec_name)).toEqual([before.p.streams[0]?.codec_name as string]);
        expect(p.format.duration).toBe(before.p.format.duration);

        const pics = p.streams.filter((s) => s.codec_type === "video");
        expect(pics).toHaveLength(1);
        expect(pics[0]?.disposition.attached_pic).toBe(1);
        expect(await picture(output)).toEqual(readFileSync(join(dir, cover)));
      });
    }
  }

  test("opus embeds a cover whose base64 exceeds the argv limit", async () => {
    const output = join(dir, "big.opus");
    const big = join(dir, "big.png");
    expect(Math.ceil(readFileSync(big).length / 3) * 4).toBeGreaterThan(128 * 1024);
    await retag({
      ffmpeg: FFMPEG as string,
      input: join(dir, "in.opus"),
      output,
      format: "opus",
      tags: TAGS,
      cover: big,
    });
    const { p } = await probe(output);
    const pic = p.streams.find((s) => s.codec_type === "video");
    expect([pic?.width, pic?.height]).toEqual([400, 400]);
    expect(await picture(output)).toEqual(readFileSync(big));
  });

  test("without optional parts: no picture, album artist falls back to the first artist", async () => {
    for (const format of FORMATS) {
      const output = join(dir, `bare.${format}`);
      await retag({
        ffmpeg: FFMPEG as string,
        input: join(dir, `in.${format}`),
        output,
        format,
        tags: {
          ...TAGS,
          album: null,
          albumArtist: null,
          year: null,
          trackNo: null,
          discNo: null,
          isrc: null,
        },
      });
      const { p, tags } = await probe(output);
      expect(tags).toMatchObject({ title: "Under Pressure", album_artist: "Queen" });
      for (const k of ["album", "date", "track", "lyrics", "replaygain_track_gain", "isrc", "tsrc"])
        expect(tags[k]).toBeUndefined();
      expect(p.streams.map((s) => s.codec_type)).toEqual(["audio"]);
    }
  });

  test("measureReplayGain tracks loudness; a negative gain is written with its sign", async () => {
    const quiet = await measureReplayGain({
      ffmpeg: FFMPEG as string,
      file: join(dir, "sine.wav"),
    });
    const loud = await measureReplayGain({ ffmpeg: FFMPEG as string, file: join(dir, "loud.wav") });
    // 8× the amplitude: 8× the peak, 20·log10(8) ≈ 18.06 dB less gain.
    expect(loud.peak / quiet.peak).toBeCloseTo(8, 1);
    expect(quiet.gainDb - loud.gainDb).toBeCloseTo(18.06, 0);
    expect(quiet.gainDb).toBeGreaterThan(0);
    expect(loud.gainDb).toBeLessThan(0);
    const output = join(dir, "loud.mp3");
    await retag({
      ffmpeg: FFMPEG as string,
      input: join(dir, "in.mp3"),
      output,
      format: "mp3",
      tags: TAGS,
      replayGain: loud,
    });
    const { tags } = await probe(output);
    expect(tags.replaygain_track_gain).toMatch(/^-\d+\.\d\d dB$/);
  });

  test("unreadable input fails with ffmpeg's last stderr lines", async () => {
    const err = await retag({
      ffmpeg: FFMPEG as string,
      input: join(dir, "missing.opus"),
      output: join(dir, "x.opus"),
      format: "opus",
      tags: TAGS,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FfmpegError);
    expect(err).toMatchObject({ kind: "failed", code: expect.any(Number) });
    expect((err as Error).message).toContain("No such file or directory");
  });

  test("a cover that is neither JPEG nor PNG is rejected", async () => {
    const bogus = join(dir, "cover.webp");
    await Bun.write(bogus, "RIFF\0\0\0\0WEBPVP8 ");
    const err = await retag({
      ffmpeg: FFMPEG as string,
      input: join(dir, "in.m4a"),
      output: join(dir, "x.m4a"),
      format: "m4a",
      tags: TAGS,
      cover: bogus,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "failed" });
  });

  test.skipIf(!existsSync("/dev/full"))("a full disk is classified as no-space", async () => {
    const err = await retag({
      ffmpeg: FFMPEG as string,
      input: join(dir, "in.mp3"),
      output: "/dev/full",
      format: "mp3",
      tags: TAGS,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FfmpegError);
    expect((err as FfmpegError).kind).toBe("no-space");
  });

  test("an already aborted signal never spawns ffmpeg", async () => {
    const err = await measureReplayGain({
      ffmpeg: "/nonexistent/ffmpeg",
      file: join(dir, "sine.wav"),
      signal: AbortSignal.abort(),
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "canceled" });
  });

  test.skipIf(!Bun.which("mkfifo"))("aborting kills a running ffmpeg", async () => {
    // Opening a FIFO nobody writes to blocks ffmpeg until it is killed.
    const fifo = join(dir, "stall.fifo");
    await Bun.$`mkfifo ${fifo}`;
    const ac = new AbortController();
    const pending = measureReplayGain({
      ffmpeg: FFMPEG as string,
      file: fifo,
      signal: ac.signal,
    }).catch((e: unknown) => e);
    // measureReplayGain spawns synchronously, before its first await: this aborts a live process.
    ac.abort();
    expect(await pending).toMatchObject({ kind: "canceled", code: null });
  });
});
