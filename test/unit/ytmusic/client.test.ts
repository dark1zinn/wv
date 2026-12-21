import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../../../src/core/net/http.ts";
import { type Clock, createRateLimiter } from "../../../src/core/net/ratelimit.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import { createYtMusicClient, type YtMusicClient } from "../../../src/providers/ytmusic/client.ts";
import { parseDurationMs } from "../../../src/providers/ytmusic/map.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import { loadFixtures, replayFetch } from "../../fixtures/ytm/replay.ts";

const fixtures = loadFixtures();
const NO_LIMIT = { requests: 1000, windowMs: 1, jitterMs: 0 };
const DAFT_PUNK = { id: "UCRr1xG_2WIDs18a6cIiCxeA", name: "Daft Punk" };

function replayClient(fetch: FetchLike = replayFetch(fixtures)): YtMusicClient {
  return createYtMusicClient({ fetch, rateLimit: NO_LIMIT });
}

function names(t: ProviderTrack): string[] {
  return t.artists.map((a) => a.name);
}

async function ytmError(p: Promise<unknown>): Promise<ProviderError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ProviderError))
    throw new Error(`expected ProviderError, got ${String(err)}`);
  return err;
}

describe("search", () => {
  test("songs, albums and artists from parallel filtered searches", async () => {
    const r = await replayClient().search("daft punk one more time", {
      kinds: ["track", "album", "artist"],
      limit: 10,
    });
    expect(r.tracks.length).toBe(10);
    expect(r.tracks[1]).toEqual({
      provider: "ytmusic",
      id: "fa5IWHDbftI",
      title: "One More Time",
      artists: [DAFT_PUNK],
      album: { id: "MPREb_7ltM34kr0mH", name: "Discovery" },
      durationMs: 321_000,
      kind: "song",
      artUrl: expect.stringContaining("w120-h120"),
    });
    for (const t of r.tracks) {
      expect(t.kind).toBe("song");
      expect(t.durationMs).toBeGreaterThan(0);
      expect(t.artists.length).toBeGreaterThan(0);
    }

    expect(r.albums[0]).toMatchObject({
      id: "MPREb_uWQeJO6Z53u",
      title: "One More Time",
      kind: "single",
      year: 2000,
      artists: [DAFT_PUNK],
    });
    expect(r.albums[1]).toMatchObject({ id: "MPREb_7ltM34kr0mH", kind: "album", year: 2001 });
    expect(r.albums[1]?.artUrl).toContain("w544-h544");

    expect(r.artists[0]).toMatchObject({ provider: "ytmusic", ...DAFT_PUNK });
    expect(r.artists[0]?.artUrl).toStartWith("https://");
  });

  test("only the requested kinds hit the network", async () => {
    let requests = 0;
    const replay = replayFetch(fixtures);
    const r = await replayClient((input, init) => {
      requests++;
      return replay(input, init);
    }).search("daft punk one more time", { kinds: ["album"], limit: 2 });
    expect(requests).toBe(1);
    expect(r.tracks).toEqual([]);
    expect(r.artists).toEqual([]);
    expect(r.albums.map((a) => a.id)).toEqual(["MPREb_uWQeJO6Z53u", "MPREb_7ltM34kr0mH"]);
  });

  test("multi-artist songs keep every artist; unlinked artists have no id", async () => {
    const tracks = await replayClient().searchTracks(
      "calvin harris this is what you came for",
      "song",
      5,
    );
    expect(tracks.length).toBe(5);
    expect(tracks[0]?.artists).toEqual([
      { id: "UCZ0Aezmtk-S2l8A9Ln-2lKw", name: "Calvin Harris" },
      { id: "UCvWtix2TtWGe9kffqnwdaMw", name: "Rihanna" },
    ]);
    expect(tracks[0]?.durationMs).toBe(223_000);
    expect(tracks[2]?.artists).toEqual([{ name: "Vermillion League" }]);
  });

  test("videos carry the uploading channel as artist", async () => {
    const tracks = await replayClient().searchTracks("queen bohemian rhapsody", "video", 3);
    expect(tracks.length).toBe(3);
    expect(tracks[0]).toMatchObject({
      id: "fJ9rUzIMcZQ",
      title: "Bohemian Rhapsody",
      kind: "video",
      durationMs: 360_000,
      artists: [{ id: "UCEPMVbUzImPl4p8k4LkGevA", name: "Queen" }],
    });
    for (const t of tracks) {
      expect(t.kind).toBe("video");
      expect(t.artists.length).toBeGreaterThan(0);
      expect(t.album).toBeUndefined();
    }
  });

  test("limit caps the list", async () => {
    const tracks = await replayClient().searchTracks("queen bohemian rhapsody", "video", 1);
    expect(tracks.map((t) => t.id)).toEqual(["fJ9rUzIMcZQ"]);
  });
});

describe("album", () => {
  test("Discovery: album artists, full album info and audio-track ids", async () => {
    const a = await replayClient().album("MPREb_7ltM34kr0mH");
    expect(a).toMatchObject({
      provider: "ytmusic",
      id: "MPREb_7ltM34kr0mH",
      title: "Discovery",
      artists: [DAFT_PUNK],
      year: 2001,
      kind: "album",
    });
    expect(a?.artUrl).toContain("w544-h544");
    expect(a?.tracks.length).toBe(14);
    a?.tracks.forEach((t, i) => {
      expect(t.kind).toBe("song");
      expect(t.artists).toEqual([DAFT_PUNK]);
      expect(t.durationMs).toBeGreaterThan(0);
      expect(t.album).toEqual({
        id: "MPREb_7ltM34kr0mH",
        name: "Discovery",
        year: 2001,
        artUrl: a.artUrl,
        trackNo: i + 1,
      });
    });
    expect(a?.tracks[0]).toMatchObject({ id: "fa5IWHDbftI", title: "One More Time" });
    expect(new Set(a?.tracks.map((t) => t.id)).size).toBe(14);
  });

  test("a single whose rows all point at one music video gets distinct audio ids", async () => {
    const a = await replayClient().album("MPREb_uWQeJO6Z53u");
    expect(a?.kind).toBe("single");
    expect(a?.year).toBe(2000);
    expect(a?.tracks.map((t) => [t.id, t.durationMs])).toEqual([
      ["WYhv-hR6Q2U", 236_000],
      ["wU26xVT_vBU", 321_000],
      ["bmjsUsS8QuM", 481_000],
    ]);
  });

  test("compilation rows keep their own artists", async () => {
    const a = await replayClient().album("MPREb_WDkg5HaYQDO");
    expect(a?.artists).toEqual([{ name: "Various Artists" }]);
    expect(a?.tracks[0] && names(a.tracks[0])).toEqual(["Redbone"]);
    expect(a?.tracks[1] && names(a.tracks[1])).toEqual(["Elton John"]);
    expect(a?.tracks.every((t) => t.album?.id === "MPREb_WDkg5HaYQDO")).toBe(true);
  });
});

describe("artist", () => {
  test("top tracks come with durations and albums", async () => {
    const a = await replayClient().artist(DAFT_PUNK.id);
    expect(a).toMatchObject({ provider: "ytmusic", ...DAFT_PUNK });
    expect(a?.artUrl).toStartWith("https://");
    expect(a?.topTracks.length).toBeGreaterThan(5);
    for (const t of a?.topTracks ?? []) expect(t.durationMs).toBeGreaterThan(0);
    expect(a?.topTracks[0]).toMatchObject({
      id: "khnokW3Mw24",
      title: "Instant Crush (feat. Julian Casablancas)",
      kind: "song",
      durationMs: 338_000,
      album: { id: "MPREb_K8qWMWVqXGi", name: "Random Access Memories" },
    });
    expect(a?.topTracks[0] && names(a.topTracks[0])).toEqual(["Daft Punk", "Julian Casablancas"]);
  });
});

describe("track", () => {
  test("a song with album and year", async () => {
    expect(await replayClient().track("fa5IWHDbftI")).toMatchObject({
      provider: "ytmusic",
      id: "fa5IWHDbftI",
      title: "One More Time",
      artists: [DAFT_PUNK],
      album: { id: "MPREb_7ltM34kr0mH", name: "Discovery", year: 2001 },
      durationMs: 321_000,
      kind: "song",
    });
  });

  test("a music video", async () => {
    const t = await replayClient().track("fJ9rUzIMcZQ");
    expect(t).toMatchObject({
      id: "fJ9rUzIMcZQ",
      kind: "video",
      artists: [{ id: "UCEPMVbUzImPl4p8k4LkGevA", name: "Queen" }],
    });
    expect(t?.durationMs).toBeGreaterThan(0);
  });
});

describe("radio", () => {
  test("the automix queue for a song, seed left out, capped at the limit", async () => {
    const tracks = await replayClient().radio("JhulBGMA7G4", 5);
    expect(tracks).toHaveLength(5);
    expect(tracks.map((t) => t.id)).not.toContain("JhulBGMA7G4");
    expect(new Set(tracks.map((t) => t.id)).size).toBe(5);
    expect(tracks[0]).toMatchObject({
      provider: "ytmusic",
      id: "Jb6gcoR266U",
      title: "Around the World",
      artists: [DAFT_PUNK],
      album: { name: "Homework", year: 1997 },
      durationMs: 430_000,
      kind: "song",
    });
  });

  test("an invalid video id needs no request", async () => {
    const fail: FetchLike = () => Promise.reject(new Error("no request expected"));
    expect(await replayClient(fail).radio("not a video id", 5)).toEqual([]);
  });
});

describe("missing items and errors", () => {
  test("unknown ids resolve to null", async () => {
    const c = replayClient();
    expect(await c.album("MPREb_xxxxxxxxxxxxx")).toBeNull();
    expect(await c.artist("UCxxxxxxxxxxxxxxxxxxxxxx")).toBeNull();
    expect(await c.track("xxxxxxxxxxx")).toBeNull();
  });

  test("malformed ids resolve to null without a request", async () => {
    const c = replayClient(() => Promise.reject(new Error("no request expected")));
    expect(await c.album("OLAK5uy_x")).toBeNull();
    expect(await c.artist("MPREb_x")).toBeNull();
    expect(await c.track("short")).toBeNull();
  });

  test("HTTP 429 → rate-limited with Retry-After", async () => {
    const c = replayClient(
      async () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
    );
    const err = await ytmError(c.searchTracks("anything", "song", 5));
    expect(err.kind).toBe("rate-limited");
    expect(err.retryAfterMs).toBe(7000);
  });

  test("fetch failure → network", async () => {
    const c = replayClient(() => Promise.reject(new TypeError("connection refused")));
    expect((await ytmError(c.album("MPREb_7ltM34kr0mH"))).kind).toBe("network");
  });

  test("a rejected session is recreated once", async () => {
    const replay = replayFetch(fixtures);
    let requests = 0;
    const c = replayClient((input, init) =>
      ++requests === 1 ? Promise.resolve(new Response("", { status: 403 })) : replay(input, init),
    );
    const tracks = await c.searchTracks("queen bohemian rhapsody", "video", 3);
    expect(tracks.length).toBe(3);
    expect(requests).toBe(2);

    const always403 = replayClient(async () => new Response("", { status: 403 }));
    expect((await ytmError(always403.searchTracks("x", "song", 1))).kind).toBe("unavailable");
  });

  test("an unexpected page shape → parse", async () => {
    const c = replayClient(async () => Response.json({ contents: { somethingNew: {} } }));
    expect((await ytmError(c.album("MPREb_7ltM34kr0mH"))).kind).toBe("parse");
  });
});

describe("createRateLimiter", () => {
  test("never starts more than `requests` calls per window", async () => {
    let now = 0;
    const clock: Clock = {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    };
    const acquire = createRateLimiter({ requests: 2, windowMs: 1000, jitterMs: 0 }, clock);
    const starts: number[] = [];
    await Promise.all(Array.from({ length: 5 }, () => acquire().then(() => starts.push(now))));
    expect(starts).toEqual([0, 0, 1000, 1000, 2000]);
  });
});

test("parseDurationMs handles hours and rejects non-durations", () => {
  expect(parseDurationMs("1:02:03")).toBe(3_723_000);
  expect(parseDurationMs("5:21")).toBe(321_000);
  expect(parseDurationMs("2.1B views")).toBe(0);
  expect(parseDurationMs("5:7")).toBe(0);
});
