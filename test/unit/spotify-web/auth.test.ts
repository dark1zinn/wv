import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import {
  createTokenManager,
  MIN_REFRESH_INTERVAL_MS,
  REFRESH_BEFORE_MS,
  type TokenManagerOptions,
} from "../../../src/providers/spotify-web/auth.ts";
import type { SpotifyManifest } from "../../../src/providers/spotify-web/manifest.ts";
import { base32Decode, totp } from "../../../src/providers/spotify-web/totp.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";
import { FakeSpotify, HOUR, json, MANIFEST } from "./fake-spotify.ts";

const SP_DC: Cookie = {
  name: "sp_dc",
  value: "fake-session-cookie",
  domain: ".spotify.com",
  path: "/",
  expires: 0,
  secure: true,
  httpOnly: true,
};

function manager(fake: FakeSpotify, opts: Partial<TokenManagerOptions> = {}) {
  return createTokenManager({
    cookies: [SP_DC],
    manifest: () => MANIFEST,
    fetch: fake.fetch,
    clock: fake.clock,
    acquire: async () => {},
    log: nullLogger,
    ...opts,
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

describe("access token", () => {
  test("sends the TOTP pair, version and session cookie", async () => {
    const fake = new FakeSpotify();
    const at = await manager(fake).accessToken();
    expect(at).toEqual({
      value: "tok-1",
      clientId: "fakeclientid",
      expiresAt: fake.clock.now() + HOUR,
      anonymous: false,
    });
    const url = fake.tokenUrls[0];
    const code = totp(base32Decode(MANIFEST.totp[0]?.s ?? ""), fake.clock.now());
    expect(url?.searchParams.get("totp")).toBe(code);
    expect(url?.searchParams.get("totpServer")).toBe(code);
    expect(url?.searchParams.get("totpVer")).toBe("61");
    expect(url?.searchParams.get("reason")).toBe("init");
    expect(url?.searchParams.get("productType")).toBe("web-player");
    expect(fake.tokenCookies[0]).toBe("sp_dc=fake-session-cookie");
  });

  test("is reused until ~5 min before expiry, then refreshed", async () => {
    const fake = new FakeSpotify();
    const tokens = manager(fake);
    expect((await tokens.accessToken()).value).toBe("tok-1");
    fake.clock.advance(HOUR - REFRESH_BEFORE_MS - 60_000);
    expect((await tokens.accessToken()).value).toBe("tok-1");
    fake.clock.advance(120_000);
    expect((await tokens.accessToken()).value).toBe("tok-2");
    expect(fake.tokenUrls.length).toBe(2);
  });

  test("concurrent callers share one refresh", async () => {
    const fake = new FakeSpotify();
    const tokens = manager(fake);
    const all = await Promise.all(Array.from({ length: 8 }, () => tokens.accessToken()));
    expect(new Set(all.map((t) => t.value))).toEqual(new Set(["tok-1"]));
    expect(fake.tokenUrls.length).toBe(1);

    const stale = all[0];
    if (!stale) throw new Error("no token");
    fake.clock.advance(MIN_REFRESH_INTERVAL_MS);
    const refreshed = await Promise.all([
      tokens.refresh(stale),
      tokens.refresh(stale),
      tokens.accessToken(),
    ]);
    expect(refreshed.map((t) => t.value)).toEqual(["tok-2", "tok-2", "tok-2"]);
    expect(fake.tokenUrls.length).toBe(2);
  });

  test("an already-expired token doesn't cause a refresh loop", async () => {
    const fake = new FakeSpotify();
    fake.token = (n) =>
      json({
        clientId: "fakeclientid",
        accessToken: `tok-${n}`,
        accessTokenExpirationTimestampMs: fake.clock.now() - 1000,
        isAnonymous: false,
      });
    const tokens = manager(fake);
    for (let i = 0; i < 10; i++) await tokens.accessToken();
    expect(fake.tokenUrls.length).toBe(1);

    // A rejected token refreshed right away waits out the minimum interval instead of hammering the endpoint.
    const start = fake.clock.now();
    const next = await tokens.refresh(await tokens.accessToken());
    expect(next.value).toBe("tok-2");
    expect(fake.clock.now() - start).toBeGreaterThanOrEqual(MIN_REFRESH_INTERVAL_MS);
    expect(fake.tokenUrls.length).toBe(2);
  });

  test("an anonymous token while a session cookie was sent is an auth error", async () => {
    const fake = new FakeSpotify();
    fake.token = () =>
      json({
        clientId: "fakeclientid",
        accessToken: "anon",
        accessTokenExpirationTimestampMs: fake.clock.now() + HOUR,
        isAnonymous: true,
      });
    const err = await providerError(manager(fake).accessToken());
    expect(err.kind).toBe("auth");
    expect(err.provider).toBe("spotify-web");

    // Without a cookie an anonymous token is what was asked for.
    expect((await manager(fake, { cookies: [] }).accessToken()).anonymous).toBe(true);
  });

  test("a rejected TOTP reloads the manifest once and retries once with it", async () => {
    const fake = new FakeSpotify();
    const newer: SpotifyManifest = {
      ...MANIFEST,
      totp: [{ v: 62, s: "MZXW6YTBOI======" }, ...MANIFEST.totp],
    };
    fake.token = (n, url) =>
      url.searchParams.get("totpVer") === "62"
        ? json({
            clientId: "fakeclientid",
            accessToken: `tok-${n}`,
            accessTokenExpirationTimestampMs: fake.clock.now() + HOUR,
            isAnonymous: false,
          })
        : json({ error: { code: 401, message: "invalid totp" } }, 401);
    let reloads = 0;
    const tokens = manager(fake, {
      reloadManifest: async () => {
        reloads++;
        return newer;
      },
    });
    expect((await tokens.accessToken()).value).toBe("tok-2");
    expect(reloads).toBe(1);
    expect(fake.tokenUrls.map((u) => u.searchParams.get("totpVer"))).toEqual(["61", "62"]);
  });

  test("a TOTP still rejected after the reload fails without further retries", async () => {
    const fake = new FakeSpotify();
    fake.token = () => json({ error: "bad request" }, 400);
    let reloads = 0;
    const err = await providerError(
      manager(fake, {
        reloadManifest: async () => {
          reloads++;
          return MANIFEST;
        },
      }).accessToken(),
    );
    expect(err.kind).toBe("unavailable");
    expect(err.status).toBe(400);
    expect(reloads).toBe(1);
    expect(fake.tokenUrls.length).toBe(2);
  });

  test("token endpoint 429 is rate-limited with Retry-After", async () => {
    const fake = new FakeSpotify();
    fake.token = () => json({}, 429, { "retry-after": "7" });
    const err = await providerError(manager(fake).accessToken());
    expect(err.kind).toBe("rate-limited");
    expect(err.retryAfterMs).toBe(7000);
  });
});

describe("client token", () => {
  test("is cached until it expires", async () => {
    const fake = new FakeSpotify();
    fake.clientTokenTtlS = 7200;
    const tokens = manager(fake);
    const [a, b] = await Promise.all([tokens.clientToken(), tokens.clientToken()]);
    expect([a, b]).toEqual(["client-1", "client-1"]);
    fake.clock.advance(HOUR - 120_000);
    expect(await tokens.clientToken()).toBe("client-1");
    fake.clock.advance(120_000);
    expect(await tokens.clientToken()).toBe("client-2");
    expect(fake.clientTokenRequests).toBe(2);
  });
});
