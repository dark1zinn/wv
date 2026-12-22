import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import type { MatchTarget, ScoredCandidate } from "../../../src/core/match/score.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { isProviderWide, Resolver } from "../../../src/daemon/resolve.ts";
import type { StreamSource } from "../../../src/daemon/streams.ts";
import { openDb } from "../../../src/db/index.ts";
import { getTracks, upsertScannedFile } from "../../../src/db/repo/library.ts";
import {
  getCachedStream,
  linkByExternalId,
  linksForTrack,
  putCachedStream,
  storedCandidates,
} from "../../../src/db/repo/links.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import { type ResolvedStream, YtdlpError } from "../../../src/tools/ytdlp.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

let db: Database;

function song(
  id: string,
  title: string,
  artist: string,
  durationMs: number,
  extra: Partial<ProviderTrack> = {},
): ProviderTrack {
  return {
    provider: "ytmusic",
    id,
    title,
    artists: [{ name: artist }],
    durationMs,
    kind: "song",
    album: { name: `${title} (Album)`, year: 2001 },
    ...extra,
  };
}

function localTrack(path: string, title: string, artist: string, durationMs: number): number {
  return upsertScannedFile(
    db,
    {
      path,
      size: 1,
      mtimeMs: 0,
      quickHash: path,
      format: "opus",
      bitrate: 160_000,
      durationMs,
      title,
      artists: [artist],
      album: "Album",
      albumArtist: artist,
      year: 2001,
      trackNo: 1,
      discNo: 1,
      isrc: null,
      rgTrackGain: null,
    },
    0,
  );
}

class FakeStreams implements StreamSource {
  readonly format = "bestaudio";
  calls: string[] = [];
  fail: Record<string, YtdlpError> = {};
  async resolve(videoId: string): Promise<ResolvedStream> {
    this.calls.push(videoId);
    const err = this.fail[videoId];
    if (err) throw err;
    return {
      url: `https://gv/${videoId}?n=${this.calls.length}`,
      headers: { "User-Agent": "UA" },
      expiresAt: NOW + 6 * HOUR,
      format: { codec: "opus" },
      formatId: "251",
      durationMs: null,
      availableAt: NOW,
    };
  }
}

class FakeYt {
  targets: MatchTarget[] = [];
  results: ScoredCandidate[] = [];
  async candidates(target: MatchTarget): Promise<ScoredCandidate[]> {
    this.targets.push(target);
    return this.results;
  }
}

const features = {
  title: 1,
  artist: 1,
  allArtists: true,
  duration: 1,
  durationDeltaMs: 0,
  type: 0.08,
  penalty: 0,
  variants: [],
};

function scored(t: ProviderTrack, score: number): ScoredCandidate {
  return { candidate: t, score, features };
}

let streams: FakeStreams;
let yt: FakeYt;
let files: Record<string, true>;

function resolver(sources: string[] = ["local", "ytmusic"]) {
  return new Resolver({
    db,
    log: nullLogger,
    sources: () => sources,
    ytmusic: yt,
    streams,
    now: () => NOW,
    fileExists: (p) => files[p] === true,
  });
}

function catalog() {
  return new Catalog({ db, log: nullLogger, ytmusic: null, now: () => NOW });
}

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  streams = new FakeStreams();
  yt = new FakeYt();
  files = {};
});

describe("Catalog.importTrack", () => {
  test("creates a canonical track with an exact link, and finds it again by that link", () => {
    const c = catalog();
    const id = c.importTrack(song("vid1", "One More Time", "Daft Punk", 321_000));
    const t = getTracks(db, [id])[0]!;
    expect(t).toMatchObject({
      title: "One More Time",
      artists: ["Daft Punk"],
      album: "One More Time (Album)",
      year: 2001,
      path: null,
    });
    expect(linkByExternalId(db, "ytmusic", "vid1")).toMatchObject({
      trackId: id,
      method: "exact",
      confidence: 1,
      kind: "song",
    });
    expect(c.importTrack(song("vid1", "renamed", "x", 1000))).toBe(id);
  });

  test("links to a local track that is clearly the same song instead of duplicating it", () => {
    const local = localTrack("/m/omt.opus", "One More Time", "Daft Punk", 320_500);
    const id = catalog().importTrack(song("vid1", "One More Time", "Daft Punk", 321_000));
    expect(id).toBe(local);
    const link = linkByExternalId(db, "ytmusic", "vid1")!;
    expect(link.method).toBe("matcher");
    expect(link.confidence).toBeGreaterThanOrEqual(0.85);
  });

  test("a different version (live) of a local song becomes its own track", () => {
    const local = localTrack("/m/omt.opus", "One More Time", "Daft Punk", 320_000);
    const id = catalog().importTrack(song("vid2", "One More Time (Live)", "Daft Punk", 330_000));
    expect(id).not.toBe(local);
  });

  test("a matcher guess for another track never steals an exact link", async () => {
    const imported = catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    const other = localTrack("/m/gone.opus", "Song (Live)", "Artist", 260_000);
    yt.results = [scored(song("v1", "Song", "Artist", 200_000), 0.6)];
    await resolver().resolve(other);
    expect(linkByExternalId(db, "ytmusic", "v1")).toMatchObject({
      trackId: imported,
      method: "exact",
    });
  });

  test("ISRC equality links directly", () => {
    const local = localTrack("/m/a.opus", "Something Else Entirely", "Nobody", 100_000);
    db.run("UPDATE tracks SET isrc = 'GBUM71029604' WHERE id = ?", [local]);
    const id = catalog().importTrack(
      song("vid3", "Bohemian Rhapsody", "Queen", 354_000, { isrc: "GBUM71029604" }),
    );
    expect(id).toBe(local);
    expect(linkByExternalId(db, "ytmusic", "vid3")?.method).toBe("isrc");
  });

  test("refs expand through YouTube Music and import every album track in order", async () => {
    const tracks = [song("a1", "Track A", "Band", 200_000), song("a2", "Track B", "Band", 210_000)];
    const c = new Catalog({
      db,
      log: nullLogger,
      now: () => NOW,
      ytmusic: {
        search: async () => ({ tracks: [], albums: [], artists: [] }),
        track: async () => null,
        album: async (id) => ({
          provider: "ytmusic",
          id,
          title: "LP",
          artists: [{ name: "Band" }],
          tracks,
        }),
        artist: async () => null,
        candidates: async () => [],
      },
    });
    const ids = await c.expand({ ref: "ytmusic:album:MPREb_x" });
    expect(getTracks(db, ids).map((t) => t.title)).toEqual(["Track A", "Track B"]);
    await expect(c.expand({ ref: "ytmusic:track:missing" })).rejects.toMatchObject({
      code: RpcCode.NOT_FOUND,
    });
  });
});

describe("Resolver", () => {
  test("a local file wins when it exists; a missing file falls through to YouTube Music", async () => {
    const id = localTrack("/m/a.opus", "Song", "Artist", 200_000);
    catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    files["/m/a.opus"] = true;
    expect((await resolver().resolve(id)).item).toEqual({ kind: "file", path: "/m/a.opus" });
    delete files["/m/a.opus"];
    const r = await resolver().resolve(id);
    expect(r).toMatchObject({ source: "ytmusic", item: { kind: "url", url: "https://gv/v1?n=1" } });
    expect(yt.targets).toEqual([]);
  });

  test("sources.order is respected: ytmusic first skips an existing local file", async () => {
    const id = localTrack("/m/a.opus", "Song", "Artist", 200_000);
    catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    files["/m/a.opus"] = true;
    expect((await resolver(["ytmusic", "local"]).resolve(id)).source).toBe("ytmusic");
  });

  test("cached URLs are reused while they have 10+ minutes left, then re-resolved", async () => {
    const id = catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    putCachedStream(db, "ytmusic", "v1", streams.format, {
      url: "https://cached",
      headers: {},
      expiresAt: NOW + 11 * 60_000,
    });
    expect((await resolver().resolve(id)).item).toMatchObject({ url: "https://cached" });
    expect(streams.calls).toEqual([]);
    putCachedStream(db, "ytmusic", "v1", streams.format, {
      url: "https://cached",
      headers: {},
      expiresAt: NOW + 9 * 60_000,
    });
    expect((await resolver().resolve(id)).item).toMatchObject({ url: "https://gv/v1?n=1" });
    expect(getCachedStream(db, "ytmusic", "v1", streams.format)?.url).toBe("https://gv/v1?n=1");
    expect((await resolver().resolve(id, { fresh: true })).item).toMatchObject({
      url: "https://gv/v1?n=2",
    });
  });

  test("invalidate drops the cached URL", async () => {
    const id = catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    const r = resolver();
    await r.resolve(id);
    r.invalidate(id);
    expect(getCachedStream(db, "ytmusic", "v1", streams.format)).toBeNull();
  });

  test("an unmatched track is matched, the link and candidates are stored, and flagged when below 0.72", async () => {
    const id = localTrack("/m/gone.opus", "Song", "Artist", 200_000);
    yt.results = [
      scored(song("best", "Song", "Artist", 201_000), 0.65),
      scored(song("worse", "Song", "Other", 260_000), 0.3),
    ];
    const r = await resolver().resolve(id);
    expect(r).toMatchObject({ source: "ytmusic", confidence: 0.65, flagged: true });
    expect(yt.targets[0]).toMatchObject({
      title: "Song",
      artists: ["Artist"],
      durationMs: 200_000,
    });
    expect(linksForTrack(db, id, "ytmusic")).toMatchObject([
      { externalId: "best", method: "matcher", confidence: 0.65 },
    ]);
    expect(storedCandidates(db, id, "ytmusic").map((c) => [c.externalId, c.rank])).toEqual([
      ["best", 0],
      ["worse", 1],
    ]);
    // The stored link is used next time; no new search.
    await resolver().resolve(id);
    expect(yt.targets).toHaveLength(1);
  });

  test("an unavailable video drops its automatic link and the next candidate plays", async () => {
    const id = localTrack("/m/gone.opus", "Song", "Artist", 200_000);
    yt.results = [
      scored(song("dead", "Song", "Artist", 200_000), 0.95),
      scored(song("alive", "Song", "Artist", 200_000), 0.9),
    ];
    streams.fail.dead = new YtdlpError("unavailable", "Video unavailable");
    const r = await resolver().resolve(id);
    expect(r.item).toMatchObject({ url: "https://gv/alive?n=2" });
    expect(linkByExternalId(db, "ytmusic", "dead")).toBeNull();
    expect(linkByExternalId(db, "ytmusic", "alive")?.trackId).toBe(id);
  });

  test("nothing at or above 0.55 is not played", async () => {
    const id = localTrack("/m/gone.opus", "Song", "Artist", 200_000);
    yt.results = [scored(song("meh", "Other Song", "Artist", 200_000), 0.5)];
    const e = await resolver()
      .resolve(id)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect((e as RpcError).code).toBe(RpcCode.NOT_FOUND);
    expect((e as RpcError).message).toContain("best 0.50");
    expect(streams.calls).toEqual([]);
  });

  test("a rate limit stops resolution with a provider error instead of trying other candidates", async () => {
    const id = catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    streams.fail.v1 = new YtdlpError("rate-limited", "HTTP Error 429");
    const e = (await resolver()
      .resolve(id)
      .catch((x: unknown) => x)) as RpcError;
    expect(e.code).toBe(RpcCode.PROVIDER_ERROR);
    expect(yt.targets).toEqual([]);
    expect(linkByExternalId(db, "ytmusic", "v1")).not.toBeNull();
  });

  test("a bot check pauses new lookups (cached URLs still play) until the cooldown ends", async () => {
    let now = NOW;
    const r = new Resolver({
      db,
      log: nullLogger,
      sources: () => ["local", "ytmusic"],
      ytmusic: yt,
      streams,
      now: () => now,
      fileExists: () => false,
    });
    const a = catalog().importTrack(song("va", "Song A", "Artist", 200_000));
    const b = catalog().importTrack(song("vb", "Song B", "Artist", 200_000));
    const c = catalog().importTrack(song("vc", "Song C", "Artist", 200_000));
    putCachedStream(db, "ytmusic", "vc", streams.format, {
      url: "https://cached-c",
      headers: {},
      expiresAt: NOW + HOUR,
    });
    streams.fail.va = new YtdlpError("bot-check", "Sign in to confirm you’re not a bot");

    const first = (await r.resolve(a).catch((x: unknown) => x)) as RpcError;
    expect(first.code).toBe(RpcCode.PROVIDER_ERROR);
    expect(first.data).toMatchObject({ scope: "provider" });
    // During the cooldown: no yt-dlp, no YouTube search, no prefetch; the cached URL still works.
    const second = (await r.resolve(b).catch((x: unknown) => x)) as RpcError;
    expect(second.data).toMatchObject({ scope: "provider" });
    r.prefetch([b]);
    expect((await r.resolve(c)).item).toMatchObject({ url: "https://cached-c" });
    expect(streams.calls).toEqual(["va"]);
    expect(yt.targets).toEqual([]);

    now += 2 * 60_000 + 1;
    expect((await r.resolve(b)).item).toMatchObject({ url: "https://gv/vb?n=2" });
  });

  test("YouTube failing as a whole stops the queue, but the next try asks again at once", async () => {
    const id = catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    const r = resolver();
    streams.fail.v1 = new YtdlpError("broken", "Unable to extract");
    const e = (await r.resolve(id).catch((x: unknown) => x)) as RpcError;
    expect(isProviderWide(e)).toBe(true);
    expect(e.message).toContain("wv update-tools");
    delete streams.fail.v1;
    expect((await r.resolve(id)).source).toBe("ytmusic");
  });

  test("concurrent resolutions of one track share a single yt-dlp run", async () => {
    const id = catalog().importTrack(song("v1", "Song", "Artist", 200_000));
    const r = resolver();
    const [a, b] = await Promise.all([r.resolve(id), r.resolve(id)]);
    expect(a).toBe(b);
    expect(streams.calls).toEqual(["v1"]);
  });
});

describe("Resolver.videoCandidates (downloads)", () => {
  test("only confident videos no other track owns; nothing is linked until one downloads", async () => {
    const c = catalog();
    const mine = c.importTrack({
      ...song("sp1", "Voyager", "Daft Punk", 227_000),
      provider: "spotify",
    });
    const other = c.importTrack(song("taken", "Voyager (Live)", "Daft Punk", 227_000));
    yt.results = [
      scored(song("taken", "Voyager", "Daft Punk", 227_000), 0.95),
      scored(song("good", "Voyager", "Daft Punk", 227_000), 0.9),
      scored(song("flagged", "Voyager", "Daft Punk", 227_000), 0.6),
    ];
    const r = resolver();
    const list = await r.videoCandidates(mine);
    expect(list.map((x) => x.videoId)).toEqual(["good"]);
    expect(linksForTrack(db, mine, "ytmusic")).toEqual([]);
    expect(linksForTrack(db, other, "ytmusic").map((l) => l.externalId)).toEqual(["taken"]);
    r.confirmVideo(mine, list[0]!);
    expect(linksForTrack(db, mine, "ytmusic")).toEqual([
      expect.objectContaining({ externalId: "good", method: "matcher", confidence: 0.9 }),
    ]);
  });

  test("an album import fills the track number an earlier import didn't know", () => {
    const c = catalog();
    const id = c.importTrack(song("v1", "One More Time", "Daft Punk", 320_000));
    expect(getTracks(db, [id])[0]?.trackNo).toBeNull();
    c.importTrack(
      song("v1", "One More Time", "Daft Punk", 320_000, {
        album: { name: "Discovery", trackNo: 1, discNo: 1 },
      }),
    );
    expect(getTracks(db, [id])[0]).toMatchObject({ trackNo: 1, discNo: 1 });
  });
});
