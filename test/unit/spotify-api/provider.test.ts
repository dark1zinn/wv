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
