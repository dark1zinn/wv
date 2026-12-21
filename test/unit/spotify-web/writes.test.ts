import { describe, expect, test } from "bun:test";
import { type LogFields, type Logger, nullLogger } from "../../../src/core/log.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import {
  createSpotifyWebProvider,
  type SpotifyWebProvider,
} from "../../../src/providers/spotify-web/provider.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";
import { FakeSpotify, fixtureData, type GqlCall, json, MANIFEST } from "./fake-spotify.ts";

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
const PLAYLIST = "0FakeOwnedPlaylist0001";
const PLAYLIST_URI = `spotify:playlist:${PLAYLIST}`;
const ONE_MORE_TIME = "0DiWol3AO6WpXZgp0goxAV";
const BOTTOM = { moveType: "BOTTOM_OF_PLAYLIST", fromUid: null };

function provider(fake: FakeSpotify, log: Logger = nullLogger): SpotifyWebProvider {
  return createSpotifyWebProvider({
    cookies: [SP_DC],
    manifest: () => MANIFEST,
    fetch: fake.fetch,
    clock: fake.clock,
    rateLimit: NO_LIMIT,
    writeRateLimit: NO_LIMIT,
    log,
  });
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

/** Success payloads as Spotify returns them for each mutation. */
const PAYLOADS: Record<string, unknown> = {
  addToLibrary: { addLibraryItems: { __typename: "AddLibraryItemsResponse" } },
  removeFromLibrary: { removeLibraryItems: { __typename: "RemoveLibraryItemsResponse" } },
  addToPlaylist: { addItemsToPlaylist: { __typename: "AddItemsToPlaylistPayload" } },
  removeFromPlaylist: { removeItemsFromPlaylist: { __typename: "RemoveItemsFromPlaylistPayload" } },
};
const okMutations = (call: GqlCall): Response =>
  json({ data: PAYLOADS[call.op] ?? fixtureData(call.op) });

const fakeIds = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${String(i).padStart(4, "0")}FakeTrackId000000x`);

const mutations = (fake: FakeSpotify) => fake.gqlCalls.filter((c) => c.op in PAYLOADS);

describe("setLiked", () => {
  test("likes with addToLibrary, track uris in batches of 50, duplicates once", async () => {
    const fake = new FakeSpotify();
    fake.gql = okMutations;
    const ids = fakeIds(120);
    await provider(fake).setLiked([...ids, ids[0] ?? ""], true);
    const calls = mutations(fake);
    expect(calls.map((c) => c.op)).toEqual(["addToLibrary", "addToLibrary", "addToLibrary"]);
    expect(calls.map((c) => (c.variables.libraryItemUris as string[]).length)).toEqual([
      50, 50, 20,
    ]);
    expect(calls[0]?.variables).toEqual({
      libraryItemUris: ids.slice(0, 50).map((id) => `spotify:track:${id}`),
      interactionId: null,
    });
    expect(calls[2]?.variables.libraryItemUris).toEqual(
      ids.slice(100).map((id) => `spotify:track:${id}`),
    );
  });

  test("unlikes with removeFromLibrary", async () => {
    const fake = new FakeSpotify();
    fake.gql = okMutations;
    await provider(fake).setLiked([ONE_MORE_TIME], false);
    expect(mutations(fake)).toMatchObject([
      {
        op: "removeFromLibrary",
        variables: { libraryItemUris: [`spotify:track:${ONE_MORE_TIME}`] },
      },
    ]);
  });

  test("no ids, no request", async () => {
    const fake = new FakeSpotify();
    await provider(fake).setLiked([], true);
    expect(fake.gqlCalls).toEqual([]);
  });
});

describe("playlistAdd", () => {
  test("appends at the bottom, in order, batch after batch", async () => {
    const fake = new FakeSpotify();
    fake.gql = okMutations;
    const ids = fakeIds(60);
    await provider(fake).playlistAdd(PLAYLIST, ids);
    const calls = mutations(fake);
    expect(calls.map((c) => c.variables)).toEqual([
      {
        playlistUri: PLAYLIST_URI,
        playlistItemUris: ids.slice(0, 50).map((id) => `spotify:track:${id}`),
        newPosition: BOTTOM,
        interactionId: null,
      },
      {
        playlistUri: PLAYLIST_URI,
        playlistItemUris: ids.slice(50).map((id) => `spotify:track:${id}`),
        newPosition: BOTTOM,
        interactionId: null,
      },
    ]);
  });

  test("an error payload in a later batch fails the call after the earlier batch went through", async () => {
    const fake = new FakeSpotify();
    fake.gql = (call, n) =>
      n === 1
        ? okMutations(call)
        : json({
            data: {
              addItemsToPlaylist: {
                __typename: "GenericError",
                message:
                  "Failed to get current state of playlist (upstream status: 503, message: Service Unavailable)",
              },
            },
          });
    const err = await providerError(provider(fake).playlistAdd(PLAYLIST, fakeIds(60)));
    expect(err.kind).toBe("unavailable");
    expect(err.message).toContain("upstream status: 503");
    expect(fake.gqlCalls.length).toBe(2);
  });
});

describe("playlistRemove", () => {
  test("removes rows by uid, once each", async () => {
    const fake = new FakeSpotify();
    fake.gql = okMutations;
    await provider(fake).playlistRemove(PLAYLIST, [
      { id: ONE_MORE_TIME, itemId: "00000000fakeuid1" },
      { id: "3zOYmiNOuyDL0ClxJcEJ0T", itemId: "00000000fakeuid2" },
      { id: ONE_MORE_TIME, itemId: "00000000fakeuid1" },
    ]);
    expect(fake.gqlCalls).toMatchObject([
      {
        op: "removeFromPlaylist",
        variables: { playlistUri: PLAYLIST_URI, uids: ["00000000fakeuid1", "00000000fakeuid2"] },
      },
    ]);
  });

  test("without itemId, reads every page and removes every row of that track", async () => {
    const fake = new FakeSpotify();
    const page2 = structuredClone(fixtureData("fetchPlaylist-owned")) as {
      playlistV2: {
        content: { pagingInfo: { offset: number }; items: { uid: string }[] };
      };
    };
    const [first, second] = page2.playlistV2.content.items;
    if (!first || !second) throw new Error("fixture changed");
    first.uid = "00000000fakeuid5";
    second.uid = "00000000fakeuid6";
    page2.playlistV2.content.items = [first, second];
    page2.playlistV2.content.pagingInfo.offset = 4;
    fake.gql = (call) =>
      call.op === "fetchPlaylist"
        ? json({ data: call.variables.offset === 0 ? fixtureData("fetchPlaylist-owned") : page2 })
        : okMutations(call);

    await provider(fake).playlistRemove(PLAYLIST, [
      { id: ONE_MORE_TIME },
      { id: "0KZi2EIPlUGzm75Mcp9MGo", itemId: "00000000fakeuid4" },
    ]);
    expect(fake.gqlCalls.map((c) => [c.op, c.variables.offset])).toEqual([
      ["fetchPlaylist", 0],
      ["fetchPlaylist", 4],
      ["removeFromPlaylist", undefined],
    ]);
    expect(fake.gqlCalls[0]?.variables).toMatchObject({ uri: PLAYLIST_URI, limit: 50 });
    expect(fake.gqlCalls[2]?.variables).toEqual({
      playlistUri: PLAYLIST_URI,
      uids: ["00000000fakeuid4", "00000000fakeuid1", "00000000fakeuid5"],
    });
  });

  test("a track that isn't in the playlist removes nothing", async () => {
    const fake = new FakeSpotify();
    const data = structuredClone(fixtureData("fetchPlaylist-owned")) as {
      playlistV2: { content: { totalCount: number } };
    };
    data.playlistV2.content.totalCount = 4;
    fake.gql = () => json({ data });
    await provider(fake).playlistRemove(PLAYLIST, [{ id: "5NotInThisPlaylist0000" }]);
    expect(fake.gqlCalls.map((c) => c.op)).toEqual(["fetchPlaylist"]);
  });

  test("edit-permission failures are forbidden", async () => {
    const fake = new FakeSpotify();
    fake.gql = () =>
      json({
        data: {
          removeItemsFromPlaylist: {
            __typename: "GenericError",
            message: "Failed to apply changes (upstream status: 403, message: Forbidden)",
          },
        },
      });
    const err = await providerError(
      provider(fake).playlistRemove(PLAYLIST, [{ id: ONE_MORE_TIME, itemId: "x" }]),
    );
    expect(err.kind).toBe("forbidden");
  });
});

describe("mutation errors", () => {
  test("GraphQL errors fail a mutation even next to data", async () => {
    const fake = new FakeSpotify();
    fake.gql = () =>
      json({
        data: { addLibraryItems: null },
        errors: [{ message: "Permission denied" }],
      });
    const err = await providerError(provider(fake).setLiked([ONE_MORE_TIME], true));
    expect(err.kind).toBe("forbidden");
    expect(err.message).toContain("Permission denied");
  });

  test("HTTP 403 is forbidden, 429 rate-limited", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({}, 403);
    expect((await providerError(provider(fake).playlistAdd(PLAYLIST, [ONE_MORE_TIME]))).kind).toBe(
      "forbidden",
    );
    fake.gql = () => json({}, 429, { "retry-after": "2" });
    const err = await providerError(provider(fake).setLiked([ONE_MORE_TIME], false));
    expect(err.kind).toBe("rate-limited");
    expect(err.retryAfterMs).toBe(2000);
  });

  test("a response without the payload is a parse error", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: { somethingElse: {} } });
    expect((await providerError(provider(fake).setLiked([ONE_MORE_TIME], true))).kind).toBe(
      "parse",
    );
  });
});

describe("searchTracks", () => {
  test("maps tracks best first, skipping music videos and non-tracks", async () => {
    const fake = new FakeSpotify();
    const skipped: LogFields[] = [];
    const log: Logger = {
      debug: (msg, fields) => {
        if (msg === "spotify-web: skipped item") skipped.push(fields ?? {});
      },
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => log,
    };
    const tracks = await provider(fake, log).searchTracks("daft punk one more time", 10);
    expect(fake.gqlCalls).toMatchObject([
      {
        op: "searchTracks",
        variables: { searchTerm: "daft punk one more time", offset: 0, limit: 10 },
      },
    ]);
    expect(tracks).toEqual([
      {
        provider: "spotify",
        id: ONE_MORE_TIME,
        title: "One More Time",
        artists: [{ id: "4tZwfgrHOc3mvqYlEYSvVi", name: "Daft Punk" }],
        album: {
          id: "2noRn2Aes5aoNVsU6iWThc",
          name: "Discovery",
          artUrl: "https://i.scdn.co/image/ab67616d0000b2731e81bff9807a9e629fce5ade",
        },
        artUrl: "https://i.scdn.co/image/ab67616d0000b2731e81bff9807a9e629fce5ade",
        durationMs: 320357,
        explicit: false,
      },
      {
        provider: "spotify",
        id: "3FakeExplicitTrack0000",
        title: "One More Time (Fake Cover)",
        artists: [
          { id: "5FakeCoverArtist000000", name: "Fake Cover Band" },
          { id: "6FakeFeatureArtist0000", name: "Fake Feature" },
        ],
        album: { id: "4FakeCoverAlbum0000000", name: "Fake Covers" },
        durationMs: 210000,
        explicit: true,
      },
    ]);
    expect(skipped).toEqual([
      { reason: "music video", uri: "spotify:track:1FakeMusicVideoTrack00", type: "Track" },
      { reason: "not a track", uri: "spotify:track:2FakeRemovedTrack00000", type: "NotFound" },
    ]);
  });

  test("isrc: queries go to Spotify's search as is; limit caps the request and the result", async () => {
    const fake = new FakeSpotify();
    const tracks = await provider(fake).searchTracks("isrc:GBDUW0000059", 1);
    expect(fake.gqlCalls[0]?.variables).toMatchObject({
      searchTerm: "isrc:GBDUW0000059",
      limit: 1,
    });
    expect(tracks.map((t) => t.id)).toEqual([ONE_MORE_TIME]);
    await provider(fake).searchTracks("x", 500);
    expect(fake.gqlCalls[1]?.variables).toMatchObject({ limit: 50 });
  });

  test("blank query or zero limit asks nothing", async () => {
    const fake = new FakeSpotify();
    expect(await provider(fake).searchTracks("  ", 5)).toEqual([]);
    expect(await provider(fake).searchTracks("abc", 0)).toEqual([]);
    expect(fake.gqlCalls).toEqual([]);
  });

  test("an unexpected shape is a parse error", async () => {
    const fake = new FakeSpotify();
    fake.gql = () => json({ data: { searchV2: {} } });
    expect((await providerError(provider(fake).searchTracks("abc", 5))).kind).toBe("parse");
  });
});

describe("createPlaylist", () => {
  const NEW_ID = "7FakeNewPlaylist000000";

  test("creates the list, then adds it unpublished to the top of the user's rootlist", async () => {
    const fake = new FakeSpotify();
    fake.playlistApi = (call) =>
      call.path === "/playlist"
        ? json({ uri: `spotify:playlist:${NEW_ID}`, revision: "AAAAAQ==" })
        : json({ revision: "AAAAAg==" });
    const id = await provider(fake).createPlaylist?.("wv sync test", { description: "made by wv" });
    expect(id).toBe(NEW_ID);
    expect(fake.playlistApiCalls).toEqual([
      {
        path: "/playlist",
        authorization: "Bearer tok-1",
        body: {
          ops: [
            {
              kind: "UPDATE_LIST_ATTRIBUTES",
              updateListAttributes: {
                newAttributes: { values: { name: "wv sync test", description: "made by wv" } },
              },
            },
          ],
          info: { source: { client: "WEBPLAYER" } },
        },
      },
      {
        // The username from profileAttributes.
        path: "/user/wvtestuser/rootlist/changes",
        authorization: "Bearer tok-1",
        body: {
          deltas: [
            {
              ops: [
                {
                  kind: "ADD",
                  add: {
                    addFirst: true,
                    items: [
                      {
                        uri: `spotify:playlist:${NEW_ID}`,
                        attributes: { timestamp: String(fake.clock.now()), public: false },
                      },
                    ],
                  },
                },
              ],
              info: { source: { client: "WEBPLAYER" } },
            },
          ],
          wantResultingRevisions: false,
          wantSyncResult: false,
          nonces: [],
        },
      },
    ]);
  });

  test("HTTP 403 is forbidden; a response without a uri is a parse error and adds nothing", async () => {
    const fake = new FakeSpotify();
    fake.playlistApi = () => json({}, 403);
    expect(
      (await providerError(provider(fake).createPlaylist?.("x") ?? Promise.resolve())).kind,
    ).toBe("forbidden");
    fake.playlistApi = () => json({ revision: "AAAAAQ==" });
    const err = await providerError(provider(fake).createPlaylist?.("x") ?? Promise.resolve());
    expect(err.kind).toBe("parse");
    expect(fake.playlistApiCalls.map((c) => c.path)).toEqual(["/playlist", "/playlist"]);
  });
});
