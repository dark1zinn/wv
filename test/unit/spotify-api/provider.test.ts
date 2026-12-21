import { describe, expect, test } from "bun:test";
import { ProviderError } from "../../../src/providers/errors.ts";
import { createSpotifyApiProvider } from "../../../src/providers/spotify-api/provider.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import { fakeClock, fakeFetch, fixture, json, NO_LIMIT, type Recorded, tokens } from "./helpers.ts";

const ROUTES: Record<string, string> = {
  "/v1/me": "me",
  "/v1/me/playlists": "me-playlists",
  "/v1/me/tracks": "me-tracks",
  "/v1/playlists/0aaaaaaaaaaaaaaaaaaaa1": "playlist",
  "/v1/playlists/0aaaaaaaaaaaaaaaaaaaa1/items": "playlist-items",
  "/v1/tracks/0DiWol3AO6WpXZgp0goxAV": "track",
};

function provider() {
  const fetch = fakeFetch({
    api: async (req: Recorded) => {
      const name = ROUTES[req.url.pathname];
      return name
        ? json(await fixture(name))
        : json({ error: { status: 404, message: "Resource not found" } }, 404);
    },
  });
  const p = createSpotifyApiProvider({
    tokens: tokens(),
    onTokens: () => {},
    fetch,
    clock: fakeClock(),
    rateLimit: NO_LIMIT,
  });
  return { p, fetch };
}

const ONE_MORE_TIME: ProviderTrack = {
  provider: "spotify",
  id: "0DiWol3AO6WpXZgp0goxAV",
  title: "One More Time",
  artists: [{ id: "4tZwfgrHOc3mvqYlEYSvVi", name: "Daft Punk" }],
  album: {
    id: "2noRn2Aes5aoNVsU6iWThc",
    name: "Discovery",
    artUrl: "https://i.scdn.co/image/ab67616d0000b273fakediscovery640",
    year: 2001,
    trackNo: 1,
    discNo: 1,
  },
  durationMs: 320_357,
  isrc: "GBDUW0000053",
  explicit: false,
  artUrl: "https://i.scdn.co/image/ab67616d0000b273fakediscovery640",
};

const OUTSIDE: ProviderTrack = {
  provider: "spotify",
  id: "6E9Q6wgmTMhDgSbN8HZSnv",
  title: "Outside (feat. Ellie Goulding)",
  artists: [
    { id: "7CajNmpbOovFoOoasH2HaY", name: "Calvin Harris" },
    { id: "0X2BH1fck6amBIoJhDVmmJ", name: "Ellie Goulding" },
  ],
  album: {
    id: "2Hqc6U3nf5UpLz4lpY4aZ8",
    name: "Outside (feat. Ellie Goulding)",
    artUrl: "https://i.scdn.co/image/ab67616d0000b273fakeoutside640",
    year: 2014,
    trackNo: 1,
    discNo: 1,
  },
  durationMs: 227_266,
  isrc: "GBARS1400329",
  explicit: true,
  artUrl: "https://i.scdn.co/image/ab67616d0000b273fakeoutside640",
};

describe("spotify-api provider", () => {
  test("identity", () => {
    const { p } = provider();
    expect(p.id).toBe("spotify-api");
    expect(p.service).toBe("spotify");
  });

  test("account() from /me (no product field since Feb 2026)", async () => {
    const { p } = provider();
    expect(await p.account()).toEqual({ id: "testuser123", name: "Test User" });
  });

  test("myPlaylists maps owner, writable, snapshot, counts and art", async () => {
    const { p, fetch } = provider();
    const page = await p.myPlaylists();
    expect(page.total).toBe(53);
    expect(page.next).toBe("https://api.spotify.com/v1/me/playlists?offset=50&limit=50");
    expect(page.items).toEqual([
      {
        provider: "spotify",
        id: "0aaaaaaaaaaaaaaaaaaaa1",
        name: "Test Playlist One",
        owner: { id: "testuser123", name: "Test User" },
        writable: true,
        trackCount: 42,
        snapshot: "AAAAAfakesnapshot0001",
        artUrl: "https://mosaic.scdn.co/640/fake-large",
      },
      {
        provider: "spotify",
        id: "0aaaaaaaaaaaaaaaaaaaa2",
        name: "Followed Playlist",
        description: "Some friend's mix",
        owner: { id: "otheruser456", name: "Other User" },
        writable: false,
        trackCount: 7,
        snapshot: "AAAAAfakesnapshot0002",
      },
      {
        provider: "spotify",
        id: "0aaaaaaaaaaaaaaaaaaaa3",
        name: "Shared Playlist",
        owner: { id: "otheruser456", name: "otheruser456" },
        writable: true,
        trackCount: 3,
        snapshot: "AAAAAfakesnapshot0003",
      },
    ]);
    const list = fetch.calls.find((c) => c.url.pathname === "/v1/me/playlists");
    expect(list?.url.searchParams.get("limit")).toBe("50");

    // The cursor is followed verbatim; /me is fetched once per provider.
    await p.myPlaylists(page.next ?? "");
    expect(fetch.calls.at(-1)?.url.href).toBe(page.next ?? "");
    expect(fetch.calls.filter((c) => c.url.pathname === "/v1/me")).toHaveLength(1);
  });

  test("playlist(id) asks for metadata only; unknown ids are null", async () => {
    const { p, fetch } = provider();
    expect(await p.playlist("0aaaaaaaaaaaaaaaaaaaa1")).toMatchObject({
      id: "0aaaaaaaaaaaaaaaaaaaa1",
      writable: true,
      trackCount: 42,
      snapshot: "AAAAAfakesnapshot0001",
    });
    const call = fetch.calls.find((c) => c.url.pathname.startsWith("/v1/playlists/"));
    expect(call?.url.searchParams.get("fields")).toContain("snapshot_id");
    expect(call?.url.searchParams.get("fields")).not.toContain("items(");
    expect(await p.playlist("0aaaaaaaaaaaaaaaaaaaa9")).toBeNull();
  });

  test("playlistItems skips episodes, local files and null items", async () => {
    const { p, fetch } = provider();
    const page = await p.playlistItems("0aaaaaaaaaaaaaaaaaaaa1");
    expect(page.total).toBe(142);
    expect(page.next).toContain("offset=100");
    expect(page.items).toEqual([
      { track: ONE_MORE_TIME, addedAt: Date.parse("2024-05-01T12:00:00Z") },
      // Old rows: epoch added_at means unknown; the deprecated `track` key is still read.
      { track: OUTSIDE },
    ]);
    const call = fetch.calls.find((c) => c.url.pathname.endsWith("/items"));
    expect(call?.url.searchParams.get("limit")).toBe("100");
    expect(call?.url.searchParams.get("additional_types")).toBe("track,episode");
  });

  test("likedTracks maps saved tracks newest first with likedAt", async () => {
    const { p, fetch } = provider();
    const page = await p.likedTracks();
    expect(page).toEqual({
      items: [
        { track: OUTSIDE, likedAt: Date.parse("2025-11-02T21:15:07Z") },
        { track: ONE_MORE_TIME, likedAt: Date.parse("2023-01-15T10:00:00Z") },
      ],
      next: null,
      total: 2,
    });
    expect(fetch.calls[0]?.url.searchParams.get("limit")).toBe("50");
  });

  test("track(id)", async () => {
    const { p, fetch } = provider();
    expect(await p.track("0DiWol3AO6WpXZgp0goxAV")).toEqual(ONE_MORE_TIME);
    expect(await p.track("4uLU6hMCjMI75M1A2tKUQC")).toBeNull();
    const calls = fetch.calls.length;
    expect(await p.track("not-an-id")).toBeNull();
    expect(fetch.calls).toHaveLength(calls);
  });

  test("malformed pages are parse errors", async () => {
    const fetch = fakeFetch({ api: () => json({ items: "nope" }) });
    const p = createSpotifyApiProvider({
      tokens: tokens(),
      onTokens: () => {},
      fetch,
      clock: fakeClock(),
      rateLimit: NO_LIMIT,
    });
    const err = await p.likedTracks().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("parse");
  });
});

/** Fake base-62 track ids. */
const fakeIds = (n: number, from = 0): string[] =>
  Array.from({ length: n }, (_, i) => `0fake${String(from + i).padStart(17, "0")}`);
const PL = "0aaaaaaaaaaaaaaaaaaaa1";

/** A provider whose API answers every request with `route`; writes aren't paced. */
function writer(route: (req: Recorded) => Response | Promise<Response>) {
  const fetch = fakeFetch({ api: route });
  const clock = fakeClock();
  const p = createSpotifyApiProvider({
    tokens: tokens(),
    onTokens: () => {},
    fetch,
    clock,
    rateLimit: NO_LIMIT,
    writeRateLimit: NO_LIMIT,
  });
  return { p, fetch, clock };
}

const empty = () => new Response(null, { status: 200 });
const snapshot = () => json({ snapshot_id: "AAAAAfakesnapshot0009" }, 201);

describe("spotify-api writes", () => {
  test("setLiked saves/removes track URIs via /me/library in batches of 40", async () => {
    const { p, fetch } = writer(empty);
    const ids = fakeIds(45);
    await p.setLiked(ids, true);
    await p.setLiked(ids.slice(0, 2), false);
    expect(fetch.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "PUT /v1/me/library",
      "PUT /v1/me/library",
      "DELETE /v1/me/library",
    ]);
    const uris = fetch.calls.map((c) => c.url.searchParams.get("uris")?.split(","));
    expect(uris[0]).toEqual(ids.slice(0, 40).map((id) => `spotify:track:${id}`));
    expect(uris[1]).toEqual(ids.slice(40).map((id) => `spotify:track:${id}`));
    expect(uris[2]).toEqual(ids.slice(0, 2).map((id) => `spotify:track:${id}`));
    expect(fetch.calls.every((c) => c.body === undefined)).toBe(true);
  });

  test("setLiked with no ids sends nothing", async () => {
    const { p, fetch } = writer(empty);
    await p.setLiked([], true);
    expect(fetch.calls).toHaveLength(0);
  });

  test("playlistAdd appends in order, 100 URIs per request", async () => {
    const { p, fetch } = writer(snapshot);
    const ids = fakeIds(150);
    await p.playlistAdd(PL, ids);
    expect(fetch.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      `POST /v1/playlists/${PL}/items`,
      `POST /v1/playlists/${PL}/items`,
    ]);
    expect(fetch.calls[0]?.headers.get("content-type")).toBe("application/json");
    // No `position`: Spotify appends.
    expect(fetch.calls.map((c) => c.body)).toEqual([
      { uris: ids.slice(0, 100).map((id) => `spotify:track:${id}`) },
      { uris: ids.slice(100).map((id) => `spotify:track:${id}`) },
    ]);
    expect(fetch.calls.every((c) => c.url.search === "")).toBe(true);
  });

  test("playlistRemove removes by URI, once per track, ignoring itemId", async () => {
    const { p, fetch } = writer(() => json({ snapshot_id: "AAAAAfakesnapshot0010" }));
    const ids = fakeIds(101);
    await p.playlistRemove(PL, [
      { id: ids[0] ?? "", itemId: "row-1" },
      { id: ids[0] ?? "", itemId: "row-2" },
      ...ids.slice(1).map((id) => ({ id })),
    ]);
    expect(fetch.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      `DELETE /v1/playlists/${PL}/items`,
      `DELETE /v1/playlists/${PL}/items`,
    ]);
    expect(fetch.calls.map((c) => c.body)).toEqual([
      { items: ids.slice(0, 100).map((id) => ({ uri: `spotify:track:${id}` })) },
      { items: [{ uri: `spotify:track:${ids[100]}` }] },
    ]);
  });

  test("createPlaylist posts a private playlist to /me/playlists and returns its id", async () => {
    const { p, fetch } = writer(() =>
      json({ id: "0aaaaaaaaaaaaaaaaaaaa7", name: "wv sync test", public: false }, 201),
    );
    expect(await p.createPlaylist?.("wv sync test", { description: "made by wv" })).toBe(
      "0aaaaaaaaaaaaaaaaaaaa7",
    );
    await p.createPlaylist?.("No description");
    expect(fetch.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /v1/me/playlists",
      "POST /v1/me/playlists",
    ]);
    expect(fetch.calls.map((c) => c.body)).toEqual([
      { name: "wv sync test", public: false, description: "made by wv" },
      { name: "No description", public: false },
    ]);
  });

  test("createPlaylist without an id in the answer is a parse error", async () => {
    const { p } = writer(() => json({ name: "x" }, 201));
    const err = await p.createPlaylist?.("x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("parse");
  });

  test("403 on a playlist the account can't edit is forbidden, without retries", async () => {
    const { p, fetch } = writer(() =>
      json({ error: { status: 403, message: "You cannot add items to this playlist" } }, 403),
    );
    const err = await p.playlistAdd(PL, fakeIds(2)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("forbidden");
    expect(fetch.calls).toHaveLength(1);
  });

  test("429 on a write waits for Retry-After and resends the same batch", async () => {
    let n = 0;
    const { p, fetch, clock } = writer(() =>
      ++n === 1
        ? json({ error: { status: 429, message: "Too many requests" } }, 429, {
            "retry-after": "3",
          })
        : empty(),
    );
    await p.setLiked(fakeIds(1), true);
    expect(clock.sleeps).toEqual([3000]);
    expect(fetch.calls).toHaveLength(2);
    expect(fetch.calls[1]?.url.href).toBe(fetch.calls[0]?.url.href ?? "");
  });

  test("writes are paced by the write limiter", async () => {
    const fetch = fakeFetch({ api: empty });
    const clock = fakeClock();
    const p = createSpotifyApiProvider({
      tokens: tokens(),
      onTokens: () => {},
      fetch,
      clock,
      rateLimit: NO_LIMIT,
      writeRateLimit: { requests: 1, windowMs: 1000, jitterMs: 0 },
    });
    await p.setLiked(fakeIds(80), true);
    expect(clock.sleeps).toEqual([1000]);
  });
});

describe("spotify-api searchTracks", () => {
  async function searchPage(next: string | null) {
    return {
      tracks: {
        href: "https://api.spotify.com/v1/search",
        items: [await fixture("track"), null, await fixture("track-feat")],
        limit: 10,
        next,
        offset: 0,
        previous: null,
        total: 120,
      },
    };
  }

  test("type=track, the query passes through (isrc: included), limit ≤ 10 per page", async () => {
    const { p, fetch } = writer(async () => json(await searchPage(null)));
    expect(await p.searchTracks("isrc:GBDUW0000053", 1)).toEqual([ONE_MORE_TIME]);
    const q = fetch.calls[0]?.url;
    expect(q?.pathname).toBe("/v1/search");
    expect(q?.searchParams.get("q")).toBe("isrc:GBDUW0000053");
    expect(q?.searchParams.get("type")).toBe("track");
    expect(q?.searchParams.get("limit")).toBe("1");

    // Null items are skipped.
    expect(await p.searchTracks("one more time", 10)).toEqual([ONE_MORE_TIME, OUTSIDE]);
    expect(fetch.calls[1]?.url.searchParams.get("limit")).toBe("10");
  });

  test("larger limits page through `next` until enough tracks", async () => {
    const next = "https://api.spotify.com/v1/search?q=daft&type=track&offset=10&limit=10";
    const { p, fetch } = writer(async (req) =>
      json(await searchPage(req.url.searchParams.get("offset") === "10" ? null : next)),
    );
    // A page short of the limit (skipped items) is followed by the next one, then trimmed.
    expect(await p.searchTracks("daft", 3)).toEqual([ONE_MORE_TIME, OUTSIDE, ONE_MORE_TIME]);
    expect(fetch.calls.map((c) => c.url.searchParams.get("limit"))).toEqual(["3", "10"]);

    // Past the last page, what there is.
    const more = await p.searchTracks("daft", 25);
    expect(more).toEqual([ONE_MORE_TIME, OUTSIDE, ONE_MORE_TIME, OUTSIDE]);
    expect(fetch.calls[2]?.url.searchParams.get("limit")).toBe("10");
    expect(fetch.calls[3]?.url.href).toBe(next);
    expect(fetch.calls).toHaveLength(4);
  });

  test("stops once the limit is reached", async () => {
    const next = "https://api.spotify.com/v1/search?q=daft&type=track&offset=10&limit=10";
    const { p, fetch } = writer(async () => json(await searchPage(next)));
    expect(await p.searchTracks("daft", 2)).toEqual([ONE_MORE_TIME, OUTSIDE]);
    expect(await p.searchTracks("daft", 0)).toEqual([]);
    expect(fetch.calls).toHaveLength(1);
  });

  test("a response without tracks is a parse error", async () => {
    const { p } = writer(() => json({ albums: { items: [] } }));
    const err = await p.searchTracks("x", 5).catch((e: unknown) => e);
    expect((err as ProviderError).kind).toBe("parse");
  });
});
