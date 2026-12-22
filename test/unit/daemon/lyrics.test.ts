import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import type { FoundLyrics, LyricsQuery } from "../../../src/core/lyrics/lrclib.ts";
import { LyricsService } from "../../../src/daemon/lyrics.ts";
import { openDb } from "../../../src/db/index.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import { upsertLink } from "../../../src/db/repo/links.ts";
import { getLyrics, LYRICS_MISS_TTL_MS } from "../../../src/db/repo/lyrics.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";

const NOW = 1_800_000_000_000;

let db: Database;
let trackId: number;
let queries: LyricsQuery[];
let answer: () => Promise<FoundLyrics | null>;

function service(now = NOW) {
  return new LyricsService({
    db,
    log: nullLogger,
    now: () => now,
    fetchLyrics: async (q) => {
      queries.push(q);
      return answer();
    },
  });
}

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  queries = [];
  answer = async () => null;
  trackId = upsertScannedFile(
    db,
    {
      path: "/m/song.opus",
      size: 1,
      mtimeMs: 0,
      quickHash: "h",
      format: "opus",
      bitrate: 160_000,
      durationMs: 200_000,
      title: "Song",
      artists: ["Artist", "Guest"],
      album: "Album",
      albumArtist: "Artist",
      year: 2001,
      trackNo: 1,
      discNo: 1,
      isrc: null,
      rgTrackGain: null,
    },
    0,
  );
});

describe("LyricsService", () => {
  test("looks up once, parses synced lines and serves the cache afterwards", async () => {
    answer = async () => ({
      synced: "[00:02.00]two\n[00:01.00]one",
      plain: "one\ntwo",
      source: "lrclib",
    });
    const view = await service().get(trackId);
    expect(view).toEqual({
      trackId,
      lines: [
        { atMs: 1000, text: "one" },
        { atMs: 2000, text: "two" },
      ],
      plain: "one\ntwo",
      instrumental: false,
      source: "lrclib",
      offsetMs: 0,
    });
    expect(queries).toEqual([
      { title: "Song", artist: "Artist", album: "Album", durationMs: 200_000 },
    ]);
    expect(await service().get(trackId)).toEqual(view);
    expect(queries).toHaveLength(1);
  });

  test("an instrumental is known-empty; a miss is cached until it goes stale", async () => {
    answer = async () => ({ synced: null, plain: null, source: "lrclib" });
    expect(await service().get(trackId)).toMatchObject({
      lines: null,
      plain: null,
      instrumental: true,
    });

    db.run("DELETE FROM lyrics");
    answer = async () => null;
    const miss = await service().get(trackId);
    expect(miss).toMatchObject({ lines: null, plain: null, instrumental: false, source: null });
    await service(NOW + 1000).get(trackId);
    expect(queries).toHaveLength(2);
    await service(NOW + LYRICS_MISS_TTL_MS + 1).get(trackId);
    expect(queries).toHaveLength(3);
  });

  test("a network failure is a PROVIDER_ERROR and caches nothing", async () => {
    answer = async () => {
      throw new Error("lrclib /api/get: HTTP 503");
    };
    await expect(service().get(trackId)).rejects.toMatchObject({
      code: RpcCode.PROVIDER_ERROR,
      message: expect.stringContaining("HTTP 503"),
    });
    expect(getLyrics(db, trackId)).toBeNull();
  });

  test("concurrent requests share one lookup", async () => {
    const gate = Promise.withResolvers<FoundLyrics | null>();
    answer = () => gate.promise;
    const s = service();
    const both = Promise.all([s.get(trackId), s.get(trackId)]);
    gate.resolve({ synced: null, plain: "words", source: "lrclib" });
    expect((await both).map((v) => v.plain)).toEqual(["words", "words"]);
    expect(queries).toHaveLength(1);
  });

  test("the offset is kept without a lookup, and survives the later lookup", async () => {
    const s = service();
    expect(s.setOffset(trackId, -350)).toMatchObject({ offsetMs: -350, source: null, lines: null });
    expect(queries).toHaveLength(0);
    answer = async () => ({ synced: "[00:01.00]one", plain: null, source: "lrclib" });
    expect(await s.get(trackId)).toMatchObject({ offsetMs: -350, lines: [{ atMs: 1000 }] });
    expect(s.setOffset(trackId, 200).offsetMs).toBe(200);
    expect(queries).toHaveLength(1);
  });

  test("unknown tracks are NOT_FOUND", async () => {
    expect(() => service().get(999)).toThrow(expect.objectContaining({ code: RpcCode.NOT_FOUND }));
    expect(() => service().setOffset(999, 0)).toThrow(
      expect.objectContaining({ code: RpcCode.NOT_FOUND }),
    );
  });
});

describe("YouTube Music fallback", () => {
  const VIDEO = "aaaaaaaaaaa";
  let asked: string[];
  let ytm: () => Promise<string | null>;

  function withYtm(now = NOW) {
    return new LyricsService({
      db,
      log: nullLogger,
      now: () => now,
      fetchLyrics: async (q) => {
        queries.push(q);
        return answer();
      },
      ytmusicLyrics: async (videoId) => {
        asked.push(videoId);
        return ytm();
      },
    });
  }

  beforeEach(() => {
    asked = [];
    ytm = async () => "plain words\nfrom the video";
    upsertLink(
      db,
      {
        trackId,
        provider: "ytmusic",
        externalId: VIDEO,
        kind: "song",
        method: "matcher",
        confidence: 0.9,
      },
      NOW,
    );
  });

  test("asked only when LRCLIB has nothing; its plain lyrics are cached as ytmusic", async () => {
    const view = await withYtm().get(trackId);
    expect(view).toEqual({
      trackId,
      lines: null,
      plain: "plain words\nfrom the video",
      instrumental: false,
      source: "ytmusic",
      offsetMs: 0,
    });
    expect(asked).toEqual([VIDEO]);
    expect(await withYtm(NOW + LYRICS_MISS_TTL_MS * 10).get(trackId)).toEqual(view);
    expect(queries).toHaveLength(1);
    expect(asked).toHaveLength(1);
  });

  test("LRCLIB lyrics and instrumentals win without asking YouTube Music", async () => {
    answer = async () => ({ synced: "[00:01.00]one", plain: "one", source: "lrclib" });
    expect((await withYtm().get(trackId)).source).toBe("lrclib");
    db.run("DELETE FROM lyrics");
    answer = async () => ({ synced: null, plain: null, source: "lrclib" });
    expect(await withYtm().get(trackId)).toMatchObject({ instrumental: true, source: "lrclib" });
    expect(asked).toEqual([]);
  });

  test("an LRCLIB failure falls back too; failing both caches nothing", async () => {
    answer = async () => {
      throw new Error("HTTP 503");
    };
    expect((await withYtm().get(trackId)).source).toBe("ytmusic");
    // LRCLIB may have synced lyrics later.
    expect(getLyrics(db, trackId)).toBeNull();

    ytm = async () => {
      throw new Error("worker down");
    };
    await expect(withYtm().get(trackId)).rejects.toMatchObject({ code: RpcCode.PROVIDER_ERROR });
    // LRCLIB failed and YouTube Music has none: still a failure, not a remembered miss.
    ytm = async () => null;
    await expect(withYtm().get(trackId)).rejects.toMatchObject({ code: RpcCode.PROVIDER_ERROR });
    expect(getLyrics(db, trackId)).toBeNull();
  });

  test("a miss is cached only when both sources answered", async () => {
    ytm = async () => {
      throw new Error("worker down");
    };
    expect(await withYtm().get(trackId)).toMatchObject({ source: null, plain: null });
    expect(getLyrics(db, trackId)).toBeNull();

    ytm = async () => null;
    expect(await withYtm().get(trackId)).toMatchObject({ source: null, instrumental: false });
    expect(getLyrics(db, trackId)?.fetchedAt).toBe(NOW);
    await withYtm(NOW + 1000).get(trackId);
    expect(asked).toHaveLength(2);
  });

  test("tracks without a linked video skip YouTube Music", async () => {
    db.run("DELETE FROM track_links");
    expect((await withYtm().get(trackId)).source).toBeNull();
    expect(asked).toEqual([]);
  });
});
