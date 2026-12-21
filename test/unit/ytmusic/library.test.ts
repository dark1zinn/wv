import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { LogFields, Logger } from "../../../src/core/log.ts";
import type { FetchLike } from "../../../src/core/net/http.ts";
import type { Clock } from "../../../src/core/net/ratelimit.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import { createYtMusicClient, type YtMusicClient } from "../../../src/providers/ytmusic/client.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";
import { FIXTURE_DIR, inputUrl, loadFixtures, replayFetch } from "../../fixtures/ytm/replay.ts";

// Trimmed, scrubbed recordings of a real account (scripts/record-ytm-fixtures.ts --cookies): ≤ 5 rows per page,
// synthetic ids.
const fixtures = loadFixtures();
const signedOutFixtures = loadFixtures(join(FIXTURE_DIR, "signed-out"));
const NO_LIMIT = { requests: 1000, windowMs: 1, jitterMs: 0 };
const ME = { id: "UCfake0xxxxxxxxxxxxxxxxx", name: "Test User" };
/** Owned, 141 rows over two pages; most rows of the first page are greyed out (deleted videos). */
const OWNED = "PLfake9xxxxxxxxxxxxxxxxxxxxxxxxxxx";
/** Someone else's public playlist saved to the library. */
const SAVED = "PLfake4xxxxxxxxxxxxxxxxxxxxxxxxxxx";

function cookie(name: string, value: string): Cookie {
  return {
    name,
    value,
    domain: ".youtube.com",
    path: "/",
    expires: 0,
    secure: true,
    httpOnly: false,
  };
}
const COOKIES = [
  cookie("SID", "fake-sid"),
  cookie("__Secure-3PAPISID", "fake-3p"),
  cookie("SAPISID", "fake-sapisid"),
];

function fakeClock(): Clock & { advance(ms: number): void } {
  let t = 1_800_000_000_000;
  return { now: () => t, sleep: async () => {}, advance: (ms) => void (t += ms) };
}

function captureLog(): { log: Logger; debug: LogFields[] } {
  const debug: LogFields[] = [];
  const log: Logger = {
    debug: (_msg, fields = {}) => void debug.push(fields),
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => log,
  };
  return { log, debug };
}

function loggedIn(
  opts: { fetch?: FetchLike; clock?: Clock; log?: Logger; fixtureSet?: typeof fixtures } = {},
): YtMusicClient {
  return createYtMusicClient({
    fetch: opts.fetch ?? replayFetch(opts.fixtureSet ?? fixtures),
    rateLimit: NO_LIMIT,
    cookies: COOKIES,
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...(opts.log ? { log: opts.log } : {}),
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

describe("logged-in session", () => {
  test("signs InnerTube requests with the cookies (SAPISIDHASH from SAPISID)", async () => {
    const seen: Headers[] = [];
    const replay = replayFetch(fixtures);
    await loggedIn({
      fetch: (input, init) => {
        seen.push(new Headers(init?.headers));
        return replay(input, init);
      },
    }).account();
    const headers = seen[0];
    expect(headers?.get("authorization")).toMatch(/^SAPISIDHASH \d+_[0-9a-f]{40}$/);
    expect(headers?.get("cookie")).toStartWith("SAPISID=fake-sapisid; ");
    expect(headers?.get("cookie")).toContain("SID=fake-sid");
  });

  test("account: name, channel id, and premium false when YTM offers the upsell", async () => {
    expect(await loggedIn().account()).toEqual({ ...ME, premium: false });
  });

  test("library calls without cookies are auth errors and touch no network", async () => {
    const anon = createYtMusicClient({
      rateLimit: NO_LIMIT,
      fetch: () => {
        throw new Error("network used");
      },
    });
    for (const call of [
      anon.account(),
      anon.libraryPlaylists(),
      anon.playlist(OWNED),
      anon.playlistItems(OWNED),
      anon.likedTracks(),
    ]) {
      expect((await providerError(call)).kind).toBe("auth");
    }
  });

  test("a signed-out answer (dead cookies) is an auth error", async () => {
    const client = loggedIn({ fixtureSet: signedOutFixtures });
    expect(await providerError(client.account())).toMatchObject({
      kind: "auth",
      provider: "ytmusic",
    });
    expect((await providerError(client.likedTracks())).kind).toBe("auth");
  });
});

describe("library playlists", () => {
  test("owned and saved playlists, without Liked Music or the New playlist tile", async () => {
    const page = await loggedIn().libraryPlaylists();
    expect(page.next).toBeNull();
    // The trimmed page also has the New playlist tile and Liked Music.
    expect(page.items.map((p) => p.id)).toEqual([
      "PLfake1xxxxxx",
      "PLfake2xxxxxxxxxxxxxxxxxxxxxxxxxxx",
      SAVED,
    ]);
    expect(page.items[1]).toEqual({
      provider: "ytmusic",
      id: "PLfake2xxxxxxxxxxxxxxxxxxxxxxxxxxx",
      name: "Owned Playlist 2",
      writable: true,
      owner: ME,
      trackCount: 17,
      artUrl: expect.stringMatching(/^https:\/\//),
    });
    expect(page.items.find((p) => p.id === SAVED)).toMatchObject({
      name: "NightRunners OST",
      writable: false,
      owner: { id: "UCfake4xxxxxxxxxxxxxxxxx", name: "Other User 4" },
      trackCount: 89,
    });
  });
});

describe("playlist", () => {
  test("metadata of an owned playlist", async () => {
    expect(await loggedIn().playlist(OWNED)).toMatchObject({
      id: OWNED,
      name: "Owned Playlist 9",
      writable: true,
      owner: ME,
      trackCount: 141,
    });
  });

  test("metadata of a saved playlist (VL prefix accepted)", async () => {
    expect(await loggedIn().playlist(`VL${SAVED}`)).toMatchObject({
      id: SAVED,
      name: "NightRunners OST",
      writable: false,
      description: expect.stringContaining("Official Complete OST"),
      owner: { id: "UCfake4xxxxxxxxxxxxxxxxx", name: "Other User 4" },
      trackCount: 89,
    });
  });

  test("items page through a cursor; greyed-out rows are skipped with a debug log", async () => {
    const { log, debug } = captureLog();
    const client = loggedIn({ log });
    const first = await client.playlistItems(OWNED);
    expect(first.total).toBe(141);
    // The trimmed first page: four greyed-out rows and one video.
    expect(first.items).toEqual([
      {
        track: {
          provider: "ytmusic",
          id: "fakeVid0015",
          title: "Bazzi Mine - Chroma Key + HD",
          artists: [{ id: "UCfake47xxxxxxxxxxxxxxxx", name: "Lucas" }],
          durationMs: 25_000,
          kind: "video",
          artUrl: expect.stringMatching(/^https:\/\//),
        },
        itemId: "FAKESET000000013",
      },
    ]);
    expect(debug).toContainEqual({
      reason: "unavailable",
      id: "fakeVid0012",
      title: "Dance till you're dead dog (greenscreen effect)",
    });

    expect(first.next).toEqual(expect.any(String));
    const second = await client.playlistItems(OWNED, first.next ?? "");
    expect(second.next).toBeNull();
    expect(second.total).toBeUndefined();
    expect(second.items).toHaveLength(2);
    expect(second.items[1]).toMatchObject({
      track: { id: "fakeVid0021", title: "MIDNIGHT", kind: "song", album: { id: "MPREb_fake58" } },
      itemId: "FAKESET000000055",
    });
    for (const e of [...first.items, ...second.items]) {
      expect(e.itemId).toEqual(expect.any(String));
      expect(e.track.durationMs).toBeGreaterThan(0);
    }
  });
});

describe("liked tracks", () => {
  test("Liked Music pages newest first, without like timestamps", async () => {
    const client = loggedIn();
    const first = await client.likedTracks();
    expect(first.total).toBe(688);
    expect(first.items).toHaveLength(5);
    expect(first.items[0]).toEqual({
      track: {
        provider: "ytmusic",
        id: "fakeVid0003",
        title: "Ever Romantic / Kasane Teto",
        artists: [{ id: "UCfake5xxxxxxxxxxxxxxxxx", name: "MiliSen" }],
        durationMs: 227_000,
        kind: "video",
        artUrl: expect.stringMatching(/^https:\/\//),
      },
    });
    const second = await client.likedTracks(first.next ?? "");
    expect(second.items).toHaveLength(5);
    expect(second.next).toEqual(expect.any(String));
    const firstIds = new Set(first.items.map((e) => e.track.id));
    expect(second.items.some((e) => firstIds.has(e.track.id))).toBe(false);
  });
});

describe("cursors", () => {
  test("an unknown cursor is an unavailable error", async () => {
    const err = await providerError(loggedIn().likedTracks("not-a-cursor"));
    expect(err.kind).toBe("unavailable");
    expect(err.message).toContain("first page");
  });

  test("a cursor only pages the list it came from", async () => {
    const client = loggedIn();
    const liked = await client.likedTracks();
    expect((await providerError(client.playlistItems(OWNED, liked.next ?? ""))).kind).toBe(
      "unavailable",
    );
  });

  test("cursors expire after 10 minutes", async () => {
    const clock = fakeClock();
    const client = loggedIn({ clock });
    const first = await client.playlistItems(OWNED);
    clock.advance(10 * 60_000 + 1);
    expect((await providerError(client.playlistItems(OWNED, first.next ?? ""))).kind).toBe(
      "unavailable",
    );
  });

  test("requests a cursor page with the recorded continuation token", async () => {
    const urls: string[] = [];
    const bodies: string[] = [];
    const replay = replayFetch(fixtures);
    const client = loggedIn({
      fetch: (input, init) => {
        urls.push(inputUrl(input));
        if (typeof init?.body === "string") bodies.push(init.body);
        return replay(input, init);
      },
    });
    const first = await client.playlistItems(OWNED);
    await client.playlistItems(OWNED, first.next ?? "");
    expect(bodies.at(-1)).toContain('"continuation":"fake-continuation-4"');
    expect(first.next).not.toContain("fake-continuation");
  });
});
