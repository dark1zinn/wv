import { describe, expect, test } from "bun:test";
import { type LogFields, type Logger, nullLogger } from "../../../src/core/log.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import type { SpotifyManifest } from "../../../src/providers/spotify-web/manifest.ts";
import {
  createSpotifyWebProvider,
  type SpotifyWebProvider,
} from "../../../src/providers/spotify-web/provider.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";
import { FakeSpotify, fixtureData, HOUR, json, MANIFEST } from "./fake-spotify.ts";

const NO_LIMIT = { requests: 1000, windowMs: 1, jitterMs: 0 };
const SP_DC: Cookie = {
  name: "sp_dc",
  value: "fake-session-cookie",
  domain: ".spotify.com",
  path: "/",
  expires: 0,
  secure: true,
  httpOnly: true,
};
const DAFT_PUNK = { id: "4tZwfgrHOc3mvqYlEYSvVi", name: "Daft Punk" };

function provider(
  fake: FakeSpotify,
  manifest: SpotifyManifest = MANIFEST,
  log: Logger = nullLogger,
): SpotifyWebProvider {
  return createSpotifyWebProvider({
    cookies: [SP_DC],
    manifest: () => manifest,
    fetch: fake.fetch,
    clock: fake.clock,
    rateLimit: NO_LIMIT,
    log,
  });
}

/** A logger recording debug field sets, to see which items were skipped and why. */
function recordingLog(debug: LogFields[]): Logger {
  const log: Logger = {
    debug: (msg, fields) => {
      if (msg === "spotify-web: skipped item") debug.push(fields ?? {});
    },
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => log,
  };
  return log;
}

async function providerError(p: Promise<unknown>): Promise<ProviderError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ProviderError))
    throw new Error(`expected ProviderError, got ${String(err)}`);
  return err;
}

describe("GraphQL transport", () => {
  test("sends the persisted query with bearer, client token and app version", async () => {
    const fake = new FakeSpotify();
    await provider(fake).track("0DiWol3AO6WpXZgp0goxAV");
    expect(fake.gqlCalls).toEqual([
      {
        op: "getTrack",
        variables: { uri: "spotify:track:0DiWol3AO6WpXZgp0goxAV" },
        authorization: "Bearer tok-1",
        clientToken: "client-1",
      },
    ]);
  });

  test("401 refreshes the access token once and retries", async () => {
    const fake = new FakeSpotify();
    const p = provider(fake);
    await p.track("0DiWol3AO6WpXZgp0goxAV");
    fake.clock.advance(60_000);
    fake.gql = (call) =>
      call.authorization === "Bearer tok-1"
        ? json({ error: "expired" }, 401)
        : json({ data: fixtureData(call.op) });
    expect((await p.track("0DiWol3AO6WpXZgp0goxAV"))?.title).toBe("One More Time");
    expect(fake.tokenUrls.length).toBe(2);
    expect(fake.gqlCalls.map((c) => c.authorization)).toEqual([
      "Bearer tok-1",
      "Bearer tok-1",
      "Bearer tok-2",
    ]);
  });

  test("401 again after the refresh is an auth error", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({}, 401);
    const err = await providerError(provider(fake).likedTracks());
    expect(err.kind).toBe("auth");
    expect(fake.gqlCalls.length).toBe(2);
    expect(fake.tokenUrls.length).toBe(2);
  });

  test("429 is rate-limited with the Retry-After delay", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({}, 429, { "retry-after": "3" });
    const err = await providerError(provider(fake).likedTracks());
    expect(err.kind).toBe("rate-limited");
    expect(err.retryAfterMs).toBe(3000);
    expect(err.status).toBe(429);
  });

  test("403 is forbidden, 5xx unavailable", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ error: "Client/request not allowed" }, 403);
    expect((await providerError(provider(fake).likedTracks())).kind).toBe("forbidden");
    fake.gql = () => json({}, 503);
    const err = await providerError(provider(fake).likedTracks());
    expect(err.kind).toBe("unavailable");
    expect(err.status).toBe(503);
  });

  test("GraphQL errors without data are surfaced", async () => {
    const fake = new FakeSpotify();
    fake.gql = () =>
      json({ data: null, errors: [{ message: "PersistedQueryNotFound" }, { message: "second" }] });
    const err = await providerError(provider(fake).likedTracks());
    expect(err.kind).toBe("unavailable");
    expect(err.message).toContain("PersistedQueryNotFound; second");
  });

  test("a response of the wrong shape is a parse error", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: { me: { somethingElse: true } } });
    expect((await providerError(provider(fake).likedTracks())).kind).toBe("parse");
  });

  test("an op missing from the manifest fails clearly without a request", async () => {
    const fake = new FakeSpotify();
    const { getTrack: _, ...ops } = MANIFEST.ops;
    const err = await providerError(
      provider(fake, { ...MANIFEST, ops }).track("0DiWol3AO6WpXZgp0goxAV"),
    );
    expect(err.message).toContain('no hash for GraphQL operation "getTrack"');
    expect(fake.gqlCalls.length).toBe(0);
  });

  test("after 2 h idle the next call refreshes the token and succeeds", async () => {
    const fake = new FakeSpotify();
    const p = provider(fake);
    await p.track("0DiWol3AO6WpXZgp0goxAV");
    fake.clock.advance(2 * HOUR);
    fake.gql = (call) =>
      call.authorization === "Bearer tok-2"
        ? json({ data: fixtureData(call.op) })
        : json({ error: "token expired" }, 401);
    expect((await p.track("0DiWol3AO6WpXZgp0goxAV"))?.id).toBe("0DiWol3AO6WpXZgp0goxAV");
    expect(fake.tokenUrls.length).toBe(2);
    expect(fake.gqlCalls.at(-1)?.authorization).toBe("Bearer tok-2");
    expect(fake.gqlCalls.length).toBe(2);
  });
});

describe("mapping", () => {
  test("account from profileAttributes", async () => {
    expect(await provider(new FakeSpotify()).account()).toEqual({
      id: "wvtestuser",
      name: "WV Test User",
    });
  });

  test("track from getTrack (recorded)", async () => {
    const fake = new FakeSpotify();
    expect(await provider(fake).track("0DiWol3AO6WpXZgp0goxAV")).toEqual({
      provider: "spotify",
      id: "0DiWol3AO6WpXZgp0goxAV",
      title: "One More Time",
      artists: [DAFT_PUNK],
      album: {
        id: "2noRn2Aes5aoNVsU6iWThc",
        name: "Discovery",
        artUrl: "https://i.scdn.co/image/ab67616d0000b2731e81bff9807a9e629fce5ade",
        year: 2001,
        trackNo: 1,
      },
      artUrl: "https://i.scdn.co/image/ab67616d0000b2731e81bff9807a9e629fce5ade",
      durationMs: 320357,
      explicit: false,
    });
  });

  test("track: missing track and malformed ids are null", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: { trackUnion: { __typename: "NotFound", message: "nope" } } });
    const p = provider(fake);
    expect(await p.track("0DiWol3AO6WpXZgp0goxAV")).toBeNull();
    expect(await p.track("not-an-id")).toBeNull();
    expect(fake.gqlCalls.length).toBe(1);
  });

  test("myPlaylists from libraryV3: playlists only, writable when owned or collaborative", async () => {
    const fake = new FakeSpotify();
    const skipped: LogFields[] = [];
    const page = await provider(fake, MANIFEST, recordingLog(skipped)).myPlaylists();
    expect(page.total).toBe(9);
    expect(page.next).toBe("5");
    expect(skipped).toEqual([
      {
        reason: "unavailable playlist",
        uri: "spotify:playlist:0FakeGonePlaylist00001",
        type: "PlaylistResponseWrapper",
      },
    ]);
    expect(page.items).toEqual([
      {
        provider: "spotify",
        id: "0FakeOwnedPlaylist0001",
        name: "Morning Mix",
        description: "Songs for the morning",
        owner: { id: "wvtestuser", name: "WV Test User" },
        writable: true,
        snapshot: "AAAAAFakeRevisionOwned1xxxxxxxxx",
        artUrl: "https://i.scdn.co/image/fake-owned-1-640",
      },
      {
        provider: "spotify",
        id: "37i9dQZF1DXcBWIGoYBM5M",
        name: "Today’s Top Hits",
        description: "The hottest 50.",
        owner: { id: "spotify", name: "Spotify" },
        writable: false,
        snapshot: "AAAAAFakeRevisionEditorialxxxxxx",
        artUrl: "https://i.scdn.co/image/fake-editorial-1-640",
      },
      {
        provider: "spotify",
        id: "0FakeCollabPlaylist001",
        name: "Road Trip",
        owner: { id: "fakefriend", name: "Fake Friend" },
        writable: true,
        snapshot: "AAAAAFakeRevisionCollabxxxxxxxxx",
        artUrl: "https://i.scdn.co/image/fake-collab-1-640",
      },
      {
        provider: "spotify",
        id: "0FakeFollowedPlaylist1",
        name: "Friend's Picks",
        description: "Picked by a friend",
        owner: { id: "fakefriend", name: "Fake Friend" },
        writable: false,
        snapshot: "AAAAAFakeRevisionFollowedxxxxxxx",
        artUrl: "https://i.scdn.co/image/fake-followed-1-640",
      },
    ]);
    const lib = fake.gqlCalls.find((c) => c.op === "libraryV3");
    expect(lib?.variables).toMatchObject({ filters: ["Playlists"], offset: 0, limit: 50 });

    await provider(fake).myPlaylists("5");
    expect(fake.gqlCalls.at(-1)?.variables).toMatchObject({ offset: 5 });
  });

  test("myPlaylists: owner match and CONTRIBUTOR permission are writable without capability info", async () => {
    const fake = new FakeSpotify();
    const data = structuredClone(fixtureData("libraryV3")) as {
      me: { libraryV3: { items: { item: { data: Record<string, unknown> } }[] } };
    };
    const owned = data.me.libraryV3.items[0]?.item.data;
    const followed = data.me.libraryV3.items[3]?.item.data;
    if (!owned || !followed) throw new Error("fixture changed");
    delete owned.currentUserCapabilities;
    followed.basePermission = "CONTRIBUTOR";
    fake.gql = (call) => json({ data: call.op === "libraryV3" ? data : fixtureData(call.op) });
    const page = await provider(fake).myPlaylists();
    expect(page.items.map((p) => p.writable)).toEqual([true, false, true, true]);
  });

  test("playlist metadata of an owned playlist", async () => {
    const fake = new FakeSpotify();
    fake.gql = (call) =>
      json({ data: fixtureData(call.op === "fetchPlaylist" ? "fetchPlaylist-owned" : call.op) });
    expect(await provider(fake).playlist("0FakeOwnedPlaylist0001")).toEqual({
      provider: "spotify",
      id: "0FakeOwnedPlaylist0001",
      name: "Morning Mix",
      description: "Songs for the morning",
      owner: { id: "wvtestuser", name: "WV Test User" },
      writable: true,
      trackCount: 6,
      snapshot: "AAAAAFakeRevisionOwned1xxxxxxxxx",
      artUrl: "https://i.scdn.co/image/fake-owned-1-640",
    });
  });

  test("playlistItems of an owned playlist", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: fixtureData("fetchPlaylist-owned") });
    const page = await provider(fake).playlistItems("0FakeOwnedPlaylist0001");
    expect(page.total).toBe(6);
    expect(page.next).toBe("4");
    expect(page.items.map((e) => e.itemId)).toEqual([
      "00000000fakeuid1",
      "00000000fakeuid2",
      "00000000fakeuid3",
      "00000000fakeuid4",
    ]);
    expect(page.items[3]).toEqual({
      track: {
        provider: "spotify",
        id: "0KZi2EIPlUGzm75Mcp9MGo",
        title: "VOGUE (feat. Tame Impala & FKA Twigs)",
        artists: [
          { id: "4Gso3d4CscCijv0lmajZWs", name: "Don Toliver" },
          { id: "5INjqkS1o8h1imAzPqGZBb", name: "Tame Impala" },
          { id: "6nB0iY1cjSY1KyhYyuIIKH", name: "FKA twigs" },
        ],
        album: {
          id: "7x7rZk8fM299wJZSD7yy3n",
          name: "NITROUS",
          artUrl: "https://i.scdn.co/image/ab67616d0000b2737daa0908e25a26eb577f6f26",
          year: 2026,
          trackNo: 2,
          discNo: 1,
        },
        artUrl: "https://i.scdn.co/image/ab67616d0000b2737daa0908e25a26eb577f6f26",
        durationMs: 187906,
        explicit: true,
      },
      addedAt: Date.parse("2026-06-04T10:00:00Z"),
      itemId: "00000000fakeuid4",
    });
  });

  test("playlist metadata from fetchPlaylist (recorded, anonymous view)", async () => {
    const fake = new FakeSpotify();
    expect(await provider(fake).playlist("37i9dQZF1DXcBWIGoYBM5M")).toEqual({
      provider: "spotify",
      id: "37i9dQZF1DXcBWIGoYBM5M",
      name: "Today’s Top Hits",
      description: "The hottest 50. Cover: ASHE",
      owner: { id: "spotify", name: "Spotify" },
      writable: false,
      trackCount: 50,
      snapshot: "AAAAAGaqdIr8LyDEaqdZ/SbEMGIgdLpM",
      artUrl: "https://i.scdn.co/image/ab67706f00000002cfa356453951f3504f0e4f41",
    });
  });

  test("playlist that's gone is null", async () => {
    const fake = new FakeSpotify();
    fake.gql = (call) =>
      call.op === "fetchPlaylist"
        ? json({ data: { playlistV2: { __typename: "NotFound", message: "not found" } } })
        : json({ data: fixtureData(call.op) });
    expect(await provider(fake).playlist("1AbCdEfGhIjKlMnOpQrStU")).toBeNull();
  });

  test("playlistItems from fetchPlaylist, skipping episodes, local files and unknown items", async () => {
    const fake = new FakeSpotify();
    const recorded = fixtureData("fetchPlaylist");
    const data = structuredClone(recorded) as {
      playlistV2: { content: { items: unknown[] } };
    };
    data.playlistV2.content.items.push(
      {
        uid: "ep1",
        addedAt: null,
        itemV2: {
          __typename: "EpisodeOrChapterResponseWrapper",
          data: { __typename: "Episode", uri: "spotify:episode:x" },
        },
      },
      {
        uid: "loc1",
        addedAt: null,
        itemV2: {
          __typename: "LocalTrackResponseWrapper",
          data: { __typename: "LocalTrack", uri: "spotify:local:a:b:c:200", name: "Local" },
        },
      },
      { uid: "unk", addedAt: null, itemV2: { __typename: "UnknownType", uri: "spotify:x" } },
      {
        uid: "nf",
        addedAt: null,
        itemV2: { __typename: "TrackResponseWrapper", data: { __typename: "NotFound" } },
      },
    );
    fake.gql = () => json({ data });

    const page = await provider(fake).playlistItems("37i9dQZF1DXcBWIGoYBM5M");
    expect(page.items.length).toBe(4);
    expect(page.total).toBe(50);
    expect(page.next).toBe("8");
    expect(page.items[0]).toEqual({
      track: {
        provider: "spotify",
        id: "3zOYmiNOuyDL0ClxJcEJ0T",
        title: "Stop The Wedding!",
        artists: [{ id: "6P5NO5hzJbuOqSdyPB7SJM", name: "Ashe" }],
        album: {
          id: expect.any(String),
          name: "Stop The Wedding!",
          artUrl: "https://i.scdn.co/image/ab67616d0000b2730893a0c33fd4b8497b0ef2f6",
          year: 2026,
          trackNo: 1,
          discNo: 1,
        },
        artUrl: "https://i.scdn.co/image/ab67616d0000b2730893a0c33fd4b8497b0ef2f6",
        durationMs: 198840,
        explicit: false,
      },
      addedAt: Date.parse("2026-11-06T05:02:41.791Z"),
      itemId: expect.any(String),
    });
    for (const e of page.items) expect(e.track.durationMs).toBeGreaterThan(0);
    expect(fake.gqlCalls[0]?.variables).toMatchObject({
      uri: "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
      offset: 0,
      limit: 50,
    });
  });

  test("playlistItems of a playlist that's gone is unavailable", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: { playlistV2: { __typename: "NotFound" } } });
    expect((await providerError(provider(fake).playlistItems("x"))).kind).toBe("unavailable");
  });

  test("likedTracks from fetchLibraryTracks, newest first", async () => {
    const fake = new FakeSpotify();
    const page = await provider(fake).likedTracks();
    expect(page.total).toBe(4);
    expect(page.next).toBeNull();
    expect(page.items.map((e) => e.track.id)).toEqual([
      "0DiWol3AO6WpXZgp0goxAV",
      "3zOYmiNOuyDL0ClxJcEJ0T",
      "2sFepQNyl1WjpROruP8bJ0",
      "0KZi2EIPlUGzm75Mcp9MGo",
    ]);
    const likedAt = page.items.map((e) => e.likedAt ?? 0);
    expect(likedAt).toEqual([...likedAt].sort((a, b) => b - a));
    expect(page.items[0]).toEqual({
      track: {
        provider: "spotify",
        id: "0DiWol3AO6WpXZgp0goxAV",
        title: "One More Time",
        artists: [DAFT_PUNK],
        album: {
          id: "2noRn2Aes5aoNVsU6iWThc",
          name: "Discovery",
          artUrl: "https://i.scdn.co/image/ab67616d0000b2731e81bff9807a9e629fce5ade",
          trackNo: 1,
          discNo: 1,
        },
        artUrl: "https://i.scdn.co/image/ab67616d0000b2731e81bff9807a9e629fce5ade",
        durationMs: 320357,
        explicit: false,
      },
      likedAt: Date.parse("2026-12-10T12:00:00Z"),
    });
    expect(fake.gqlCalls.at(-1)?.variables).toEqual({ offset: 0, limit: 50 });
  });

  test("likedTracks skips non-tracks and keeps region-locked tracks", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: fixtureData("fetchLibraryTracks-synthetic") });
    const skipped: LogFields[] = [];
    const page = await provider(fake, MANIFEST, recordingLog(skipped)).likedTracks();
    expect(skipped).toEqual([
      { reason: "not a track", uri: "spotify:track:5RemovedFromCatalogue00", type: "NotFound" },
      { reason: "not a track", uri: "spotify:episode:7SomePodcastEpisode000", type: "Episode" },
    ]);
    expect(page.total).toBe(4);
    expect(page.next).toBeNull();
    expect(page.items.map((e) => e.track.id)).toEqual([
      "0DiWol3AO6WpXZgp0goxAV",
      // Region-locked on Spotify still plays from YouTube Music or a local file.
      "6RegionLockedTrack00000",
    ]);
    expect(page.items[0]?.track.artists).toEqual([DAFT_PUNK]);
    expect(page.items[1]).toEqual({
      track: {
        provider: "spotify",
        id: "6RegionLockedTrack00000",
        title: "Region Locked",
        artists: [],
        durationMs: 200000,
        explicit: true,
      },
      likedAt: Date.parse("2025-03-01T00:00:00Z"),
    });
  });

  test("likedTracks pages by offset cursor", async () => {
    const fake = new FakeSpotify();
    const data = structuredClone(fixtureData("fetchLibraryTracks")) as {
      me: { library: { tracks: { totalCount: number } } };
    };
    data.me.library.tracks.totalCount = 120;
    fake.gql = () => json({ data });
    const p = provider(fake);
    expect((await p.likedTracks()).next).toBe("4");
    await p.likedTracks("50");
    expect(fake.gqlCalls.at(-1)?.variables).toEqual({ offset: 50, limit: 50 });
  });
});
