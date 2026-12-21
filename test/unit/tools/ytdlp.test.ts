import { describe, expect, test } from "bun:test";
import {
  parseStreamJson,
  STREAM_FORMAT,
  streamArgs,
  YtdlpError,
  ytdlpErrorFromStderr,
} from "../../../src/tools/ytdlp.ts";

const NOW = 1_800_000_000_000;

describe("streamArgs", () => {
  test("disables every JS runtime before enabling the chosen one, and never passes a URL as an option", () => {
    const args = streamArgs({
      runtime: { kind: "quickjs", path: "/data/bin/qjs", via: "quickjs" },
      format: STREAM_FORMAT,
      videoId: "-abc123def4",
    });
    expect(args.slice(0, 3)).toEqual([
      "--no-js-runtimes",
      "--js-runtimes",
      "quickjs:/data/bin/qjs",
    ]);
    expect(args).toContain("-J");
    expect(args).toContain("--no-playlist");
    // A video id starting with "-" must not be parsed as an option.
    expect(args.slice(-2)).toEqual(["--", "https://music.youtube.com/watch?v=-abc123def4"]);
  });

  test("no runtime still disables Deno and friends", () => {
    const args = streamArgs({ runtime: { kind: "none" }, format: "bestaudio", videoId: "x" });
    expect(args[0]).toBe("--no-js-runtimes");
    expect(args).not.toContain("--js-runtimes");
  });
});

describe("parseStreamJson", () => {
  test("reads URL, headers, format and the URL's expire parameter", () => {
    const s = parseStreamJson(
      {
        url: "https://rr1.googlevideo.com/videoplayback?expire=1800003600&itag=251",
        format_id: "251",
        acodec: "opus",
        abr: 132.7,
        ext: "webm",
        duration: 320.4,
        available_at: 1_800_000_003,
        http_headers: { "User-Agent": "UA" },
      },
      NOW,
    );
    expect(s).toEqual({
      url: "https://rr1.googlevideo.com/videoplayback?expire=1800003600&itag=251",
      headers: { "User-Agent": "UA" },
      expiresAt: 1_800_003_600_000,
      format: { codec: "opus", bitrateKbps: 133, container: "webm" },
      formatId: "251",
      durationMs: 320_400,
      availableAt: 1_800_000_003_000,
    });
  });

  test("a URL without expire gets a conservative lifetime and is available at once", () => {
    const s = parseStreamJson({ url: "https://example.com/a.m4a" }, NOW);
    expect(s.expiresAt).toBe(NOW + 3 * 60 * 60 * 1000);
    expect(s.availableAt).toBe(NOW);
    expect(s.headers).toEqual({});
  });

  test("output without a stream URL is an extractor error", () => {
    expect(() => parseStreamJson({ formats: [] }, NOW)).toThrow(YtdlpError);
  });
});

describe("ytdlpErrorFromStderr", () => {
  const cases: [string, string][] = [
    ["ERROR: [youtube] abc: Video unavailable. This video has been removed", "unavailable"],
    ["ERROR: [youtube] abc: Sign in to confirm your age", "unavailable"],
    ["ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies", "bot-check"],
    ["ERROR: unable to download: HTTP Error 429: Too Many Requests", "rate-limited"],
    ["ERROR: [youtube] abc: Requested format is not available", "format"],
    ["ERROR: [youtube] abc: nsig extraction failed", "extractor"],
  ];
  for (const [stderr, kind] of cases) {
    test(`${kind}: ${stderr.slice(0, 40)}`, () => {
      const e = ytdlpErrorFromStderr(`WARNING: noise\n${stderr}\n`, 1);
      expect(e.kind).toBe(kind as YtdlpError["kind"]);
      expect(e.message.startsWith("ERROR")).toBe(false);
    });
  }

  test("empty stderr still explains the exit", () => {
    expect(ytdlpErrorFromStderr("", 2).message).toBe("yt-dlp exited with code 2");
  });
});
