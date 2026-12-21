import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { type MatchWorker, YtMusicService } from "../../../src/daemon/ytmusic.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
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
