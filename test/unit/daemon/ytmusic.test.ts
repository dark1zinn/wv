import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { type MatchWorker, YtMusicService } from "../../../src/daemon/ytmusic.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";
import type { MatchApi, MatchEvents } from "../../../src/workers/match.ts";
import { type Handlers, serveWorker } from "../../../src/workers/rpc.ts";

interface Call {
  method: string;
  params: unknown;
}

/** An in-process stand-in for the `match` worker: real RPC framing, recorded calls, killable. */
class FakeWorker extends EventTarget implements MatchWorker {
  readonly calls: Call[] = [];
  readonly #inside = new EventTarget();

  constructor(override: Partial<Handlers<MatchApi, MatchEvents>> = {}) {
    super();
    const handlers: Handlers<MatchApi, MatchEvents> = {
      configure: (p) => void this.calls.push({ method: "configure", params: p }),
      search: () => ({ tracks: [], albums: [], artists: [] }),
      track: () => null,
      radio: () => [],
      album: () => null,
      artist: () => null,
      candidates: () => [],
      account: () => {
        this.calls.push({ method: "account", params: {} });
        return { name: "Test User" };
      },
      libraryPlaylists: () => ({ items: [], next: null }),
      playlist: () => null,
      playlistItems: () => ({ items: [], next: null }),
      likedTracks: (p) => {
        this.calls.push({ method: "likedTracks", params: p });
        return { items: [], next: null };
      },
      searchTracks: (p) => {
        this.calls.push({ method: "searchTracks", params: p });
        return [TRACK];
      },
      lyrics: () => null,
      setLiked: (p) => void this.calls.push({ method: "setLiked", params: p }),
      playlistAdd: (p) => void this.calls.push({ method: "playlistAdd", params: p }),
      playlistRemove: (p) => void this.calls.push({ method: "playlistRemove", params: p }),
      createPlaylist: (p) => {
        this.calls.push({ method: "createPlaylist", params: p });
        return "PLfake1xxxxxx";
      },
      ...override,
    };
    serveWorker(handlers, {
      postMessage: (data) =>
        queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data }))),
      addEventListener: (type, listener) => this.#inside.addEventListener(type, listener),
    });
  }

  postMessage(data: unknown): void {
    queueMicrotask(() => this.#inside.dispatchEvent(new MessageEvent("message", { data })));
  }

  terminate(): void {
    this.dispatchEvent(new Event("close"));
  }

  unref(): void {}
}

const TRACK: ProviderTrack = {
  provider: "ytmusic",
  id: "fakeVid0001",
  title: "One More Time",
  artists: [{ name: "Daft Punk" }],
  durationMs: 320_000,
  kind: "song",
};

const COOKIES: Cookie[] = [
  {
    name: "SAPISID",
    value: "fake-sapisid",
    domain: ".youtube.com",
    path: "/",
    expires: 0,
    secure: true,
    httpOnly: false,
  },
];

function serviceWith(make: () => FakeWorker) {
  const workers: FakeWorker[] = [];
  const service = new YtMusicService({
    log: nullLogger,
    spawn: () => {
      const w = make();
      workers.push(w);
      return w;
    },
  });
  return { service, workers };
}

async function rpcError(p: Promise<unknown>): Promise<RpcError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof RpcError)) throw new Error(`expected RpcError, got ${String(err)}`);
  return err;
}

describe("YtMusicService", () => {
  test("is the ytmusic account provider", () => {
    const { service } = serviceWith(() => new FakeWorker());
    expect(service.id).toBe("ytmusic");
    expect(service.service).toBe("ytmusic");
  });

  test("a restarted worker is logged in with the stored cookies before its first call", async () => {
    const { service, workers } = serviceWith(() => new FakeWorker());
    await service.setCookies(COOKIES);
    expect(workers).toHaveLength(0);

    await service.account();
    expect(workers[0]?.calls.map((c) => c.method)).toEqual(["configure", "account"]);
    expect(workers[0]?.calls[0]?.params).toEqual({ cookies: COOKIES });

    workers[0]?.terminate();
    await service.likedTracks("cursor-1");
    expect(workers).toHaveLength(2);
    expect(workers[1]?.calls).toEqual([
      { method: "configure", params: { cookies: COOKIES } },
      { method: "likedTracks", params: { cursor: "cursor-1" } },
    ]);
  });

  test("setCookies reconfigures a running worker; after null a restart stays anonymous", async () => {
    const { service, workers } = serviceWith(() => new FakeWorker());
    await service.account();
    expect(workers[0]?.calls.map((c) => c.method)).toEqual(["account"]);

    await service.setCookies(COOKIES);
    await service.setCookies(null);
    expect(workers[0]?.calls.slice(1)).toEqual([
      { method: "configure", params: { cookies: COOKIES } },
      { method: "configure", params: { cookies: null } },
    ]);

    workers[0]?.terminate();
    await service.account();
    expect(workers[1]?.calls.map((c) => c.method)).toEqual(["account"]);
  });

  test("auth failures are AUTH_REQUIRED for ytmusic", async () => {
    const { service } = serviceWith(
      () =>
        new FakeWorker({
          likedTracks: () => {
            throw new ProviderError("ytmusic", "auth", "YouTube Music answered signed out");
          },
        }),
    );
    const err = await rpcError(service.likedTracks());
    expect(err.code).toBe(RpcCode.AUTH_REQUIRED);
    expect(err.data).toEqual({ provider: "ytmusic" });
    expect(err.message).toContain("wv login ytmusic");
  });

  test("searchTracks works anonymously and remembers its hits", async () => {
    const { service, workers } = serviceWith(() => new FakeWorker());
    expect(await service.searchTracks("one more time", 5)).toEqual([TRACK]);
    expect(workers[0]?.calls).toEqual([
      { method: "searchTracks", params: { q: "one more time", limit: 5 } },
    ]);
    expect(await service.track("fakeVid0001")).toEqual(TRACK);
    expect(workers[0]?.calls).toHaveLength(1);
  });

  test("writes go to the logged-in worker", async () => {
    const { service, workers } = serviceWith(() => new FakeWorker());
    await service.setCookies(COOKIES);
    await service.setLiked(["fakeVid0001"], false);
    await service.playlistAdd("PLfake1xxxxxx", ["fakeVid0001", "fakeVid0002"]);
    await service.playlistRemove("PLfake1xxxxxx", [{ id: "fakeVid0001", itemId: "FAKESET1" }]);
    expect(await service.createPlaylist("wv sync test", { description: "d" })).toBe(
      "PLfake1xxxxxx",
    );
    expect(await service.createPlaylist("plain")).toBe("PLfake1xxxxxx");
    expect(workers[0]?.calls).toEqual([
      { method: "configure", params: { cookies: COOKIES } },
      { method: "setLiked", params: { ids: ["fakeVid0001"], liked: false } },
      {
        method: "playlistAdd",
        params: { playlistId: "PLfake1xxxxxx", ids: ["fakeVid0001", "fakeVid0002"] },
      },
      {
        method: "playlistRemove",
        params: { playlistId: "PLfake1xxxxxx", items: [{ id: "fakeVid0001", itemId: "FAKESET1" }] },
      },
      { method: "createPlaylist", params: { name: "wv sync test", description: "d" } },
      { method: "createPlaylist", params: { name: "plain" } },
    ]);
  });

  test("write failures: auth is AUTH_REQUIRED, forbidden is a PROVIDER_ERROR marked forbidden", async () => {
    const { service } = serviceWith(
      () =>
        new FakeWorker({
          setLiked: () => {
            throw new ProviderError("ytmusic", "auth", "not logged in to YouTube Music");
          },
          playlistAdd: () => {
            throw new ProviderError("ytmusic", "forbidden", "not allowed (HTTP 403)");
          },
        }),
    );
    expect((await rpcError(service.setLiked(["fakeVid0001"], true))).code).toBe(
      RpcCode.AUTH_REQUIRED,
    );
    const err = await rpcError(service.playlistAdd("PLfake1xxxxxx", ["fakeVid0001"]));
    expect(err.code).toBe(RpcCode.PROVIDER_ERROR);
    expect(err.data).toEqual({ provider: "ytmusic", kind: "forbidden" });
  });

  test("other provider failures keep their PROVIDER_ERROR mapping", async () => {
    const { service } = serviceWith(
      () =>
        new FakeWorker({
          account: () => {
            throw new ProviderError("ytmusic", "rate-limited", "HTTP 429", { retryAfterMs: 2500 });
          },
        }),
    );
    const err = await rpcError(service.account());
    expect(err.code).toBe(RpcCode.PROVIDER_ERROR);
    expect(err.data).toEqual({ provider: "ytmusic", scope: "provider", retryAfter: 3 });
  });
});
