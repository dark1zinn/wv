import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { openDb } from "../../../src/db/index.ts";
import {
  getLyrics,
  LYRICS_MISS_TTL_MS,
  lyricsStale,
  putLyrics,
} from "../../../src/db/repo/lyrics.ts";

const found = (synced: string | null, plain: string | null) =>
  ({ synced, plain, source: "lrclib" }) as const;

describe("lyrics repo", () => {
  test("stores and reads a hit; hits never go stale", () => {
    const db = openDb(":memory:", { log: nullLogger });
    expect(getLyrics(db, 1)).toBeNull();
    putLyrics(db, 1, found("[00:01.00] hi", "hi"), 100);
    const row = getLyrics(db, 1);
    expect(row).toEqual({
      synced: "[00:01.00] hi",
      plain: "hi",
      source: "lrclib",
      offsetMs: 0,
      fetchedAt: 100,
    });
    expect(lyricsStale(row, 100 + LYRICS_MISS_TTL_MS * 10)).toBe(false);
  });

  test("a miss is a negative cache row that goes stale after 7 days", () => {
    const db = openDb(":memory:", { log: nullLogger });
    expect(lyricsStale(null, 0)).toBe(true);
    putLyrics(db, 2, null, 1000);
    const row = getLyrics(db, 2);
    expect(row).toEqual({ synced: null, plain: null, source: null, offsetMs: 0, fetchedAt: 1000 });
    expect(lyricsStale(row, 1000 + LYRICS_MISS_TTL_MS)).toBe(false);
    expect(lyricsStale(row, 1000 + LYRICS_MISS_TTL_MS + 1)).toBe(true);
  });

  test("a known instrumental is not a miss", () => {
    const db = openDb(":memory:", { log: nullLogger });
    putLyrics(db, 3, found(null, null), 0);
    expect(lyricsStale(getLyrics(db, 3), LYRICS_MISS_TTL_MS * 2)).toBe(false);
  });

  test("refetch replaces texts but keeps the user's offset", () => {
    const db = openDb(":memory:", { log: nullLogger });
    putLyrics(db, 4, null, 0);
    db.query("UPDATE lyrics SET offset_ms = -350 WHERE track_id = 4").run();
    putLyrics(db, 4, found("[00:02.00] later", null), 50);
    expect(getLyrics(db, 4)).toEqual({
      synced: "[00:02.00] later",
      plain: null,
      source: "lrclib",
      offsetMs: -350,
      fetchedAt: 50,
    });
  });
});
