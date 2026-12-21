import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { search } from "../../../src/daemon/search.ts";
import type { YtMusicApi } from "../../../src/daemon/ytmusic.ts";
import { openDb } from "../../../src/db/index.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import type { ProviderTrack, SearchResults } from "../../../src/providers/types.ts";

let db: Database;
let results: SearchResults;
let fail: Error | null;

const yt: YtMusicApi = {
  search: async () => {
    if (fail) throw fail;
    return results;
  },
  track: async () => null,
  album: async () => null,
  artist: async () => null,
  candidates: async () => [],
};

function song(id: string, title: string, artist: string, durationMs: number): ProviderTrack {
  return { provider: "ytmusic", id, title, artists: [{ name: artist }], durationMs, kind: "song" };
}

function local(title: string, artist: string, durationMs: number): number {
  return upsertScannedFile(
    db,
    {
      path: `/m/${title}.opus`,
      size: 1,
      mtimeMs: 0,
      quickHash: title,
      format: "opus",
      bitrate: null,
      durationMs,
      title,
      artists: [artist],
      album: "Album",
      albumArtist: artist,
      year: null,
      trackNo: null,
      discNo: null,
      isrc: null,
      rgTrackGain: null,
    },
    0,
  );
}

const run = (
  q: string,
  extra: { providers?: ("local" | "ytmusic")[]; types?: ("track" | "album" | "artist")[] } = {},
) => search({ db, log: nullLogger, ytmusic: yt }, { q, limit: 20, ...extra });

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  results = { tracks: [], albums: [], artists: [] };
  fail = null;
});

describe("search", () => {
  test("provider hits carry refs; the best match ranks first", async () => {
    results.tracks = [
      song("a", "One More Time", "Matway", 169_000),
      song("b", "One More Time", "Daft Punk", 321_000),
    ];
    results.artists = [{ provider: "ytmusic", id: "UC1", name: "Daft Punk" }];
    const hits = await run("daft punk one more time");
    expect(hits[0]).toMatchObject({
      kind: "track",
      source: "ytmusic",
      ref: "ytmusic:track:b",
      label: "Daft Punk — One More Time",
    });
    expect(hits[0]!.score).toBe(1);
    expect(hits.find((h) => h.kind === "artist")?.ref).toBe("ytmusic:artist:UC1");
  });

  test("a YouTube song that is the same as a local track is shown once, as the local track", async () => {
    const id = local("One More Time", "Daft Punk", 320_500);
    results.tracks = [song("b", "One More Time", "Daft Punk", 321_000)];
    const hits = await run("one more time", { types: ["track"] });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "local", id });
  });

  test("a YouTube song already in the catalog comes back as the catalog track", async () => {
    const id = new Catalog({ db, log: nullLogger, ytmusic: null }).importTrack(
      song("b", "Get Lucky", "Daft Punk", 369_000),
    );
    results.tracks = [song("b", "Get Lucky", "Daft Punk", 369_000)];
    const hits = await run("get lucky", { types: ["track"] });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "local", id, track: { source: "ytmusic" } });
  });

  test("duplicate YouTube songs (same title, artist, duration) collapse into the first", async () => {
    results.tracks = [
      song("single", "Instant Crush", "Daft Punk", 338_000),
      song("album", "Instant Crush", "Daft Punk", 338_500),
    ];
    const hits = await run("instant crush", { types: ["track"] });
    expect(hits.map((h) => h.ref)).toEqual(["ytmusic:track:single"]);
  });

  test("a single named like a track hit is dropped, so the query isn't ambiguous", async () => {
    results.tracks = [song("b", "Harder, Better, Faster, Stronger", "Daft Punk", 224_000)];
    results.albums = [
      {
        provider: "ytmusic",
        id: "S1",
        title: "Harder, Better, Faster, Stronger",
        artists: [{ name: "Daft Punk" }],
        kind: "single",
      },
      {
        provider: "ytmusic",
        id: "A1",
        title: "Discovery",
        artists: [{ name: "Daft Punk" }],
        kind: "album",
      },
    ];
    const hits = await run("daft punk harder better faster stronger");
    expect(hits.map((h) => h.ref)).not.toContain("ytmusic:album:S1");
    expect(hits.map((h) => h.ref)).toContain("ytmusic:album:A1");
  });

  test("catalog track hits carry their TrackInfo; provider hits don't", async () => {
    const id = local("Song", "Artist", 100_000);
    results.tracks = [song("y", "Song Two", "Artist", 90_000)];
    const hits = await run("song", { types: ["track"] });
    expect(hits.find((h) => h.id === id)?.info).toMatchObject({ id, title: "Song", local: true });
    expect(hits.find((h) => h.ref === "ytmusic:track:y")?.info).toBeUndefined();
  });

  test("local-only searches never ask YouTube Music", async () => {
    fail = new Error("must not be called");
    local("Song", "Artist", 100_000);
    expect(await run("song", { providers: ["local"] })).toHaveLength(1);
  });

  test("a YouTube failure keeps local results, but fails a YouTube-only search", async () => {
    local("Song", "Artist", 100_000);
    fail = new RpcError(RpcCode.PROVIDER_ERROR, "offline");
    expect(await run("song")).toHaveLength(1);
    await expect(run("song", { providers: ["ytmusic"] })).rejects.toThrow("offline");
  });
});
