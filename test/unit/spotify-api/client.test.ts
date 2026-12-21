import { describe, expect, test } from "bun:test";
import { ProviderError } from "../../../src/providers/errors.ts";
import { createSpotifyApiClient } from "../../../src/providers/spotify-api/client.ts";
import type { SpotifyApiTokens } from "../../../src/providers/spotify-api/pkce.ts";
import {
  fakeClock,
  fakeFetch,
  HOUR,
  json,
  NO_LIMIT,
  type Route,
  T0,
  tokenResponse,
  tokens,
} from "./helpers.ts";

const ME = { id: "testuser123", display_name: "Test User" };

function setup(
  routes: { token?: Route; api?: Route },
  over: Partial<SpotifyApiTokens> = {},
  clock = fakeClock(),
) {
  const fetch = fakeFetch(routes);
  const saved: SpotifyApiTokens[] = [];
  const client = createSpotifyApiClient({
    tokens: tokens(over),
    onTokens: (t) => {
      saved.push(t);
    },
    fetch,
    clock,
    rateLimit: NO_LIMIT,
  });
  return { client, fetch, saved, clock };
}

async function providerError(p: Promise<unknown>): Promise<ProviderError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof ProviderError)) throw new Error(`expected ProviderError, got ${String(e)}`);
  return e;
}

const bearer = (r: { headers: Headers }) => r.headers.get("authorization");

describe("token refresh", () => {
  test("refreshes when < 60 s are left, keeps issuedAt and reports the new tokens", async () => {
    const { client, fetch, saved } = setup(
      { token: () => tokenResponse(1), api: () => json(ME) },
      { expiresAt: T0 + 30_000 },
    );
    expect(await client.get("me")).toEqual(ME);
    const [refresh, api] = fetch.calls;
    expect(refresh?.url.href).toBe("https://accounts.spotify.com/api/token");
    expect(refresh?.headers.get("authorization")).toBeNull();
    expect(Object.fromEntries(refresh?.form ?? [])).toEqual({
      grant_type: "refresh_token",
      refresh_token: "refresh-0",
      client_id: "fake-client-id",
    });
    expect(api && bearer(api)).toBe("Bearer access-1");
    const expected = tokens({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: T0 + HOUR,
    });
    expect(saved).toEqual([expected]);
    expect(client.tokens()).toEqual(expected);
  });

  test("keeps the refresh token when the response has none", async () => {
    const { client, saved } = setup(
      { token: () => tokenResponse(1, false), api: () => json(ME) },
      { expiresAt: T0 - 1 },
    );
    await client.get("me");
    expect(saved[0]?.refreshToken).toBe("refresh-0");
    expect(saved[0]?.accessToken).toBe("access-1");
  });

  test("concurrent calls share one refresh", async () => {
    const { client, fetch, saved } = setup(
      { token: () => tokenResponse(1), api: () => json(ME) },
      { expiresAt: T0 - 1 },
    );
    await Promise.all([client.get("me"), client.get("me"), client.get("me/tracks")]);
    expect(fetch.calls.filter((c) => c.url.host === "accounts.spotify.com")).toHaveLength(1);
    expect(saved).toHaveLength(1);
    for (const c of fetch.calls.filter((c) => c.url.host === "api.spotify.com")) {
      expect(bearer(c)).toBe("Bearer access-1");
    }
  });

  test("invalid_grant is an auth error and later calls fail without a request", async () => {
    const { client, fetch, saved } = setup(
      {
        token: () =>
          json({ error: "invalid_grant", error_description: "Invalid refresh token" }, 400),
        api: () => json(ME),
      },
      { expiresAt: T0 - 1 },
    );
    const first = await providerError(client.get("me"));
    expect(first.kind).toBe("auth");
    expect(first.provider).toBe("spotify-api");
    expect(first.message).toContain("invalid_grant");
    const calls = fetch.calls.length;
    const second = await providerError(client.get("me/tracks"));
    expect(second).toBe(first);
    expect(fetch.calls).toHaveLength(calls);
    expect(saved).toHaveLength(0);
  });

  test("a 5xx from the token endpoint isn't fatal", async () => {
    let n = 0;
    const { client } = setup(
      { token: () => (++n === 1 ? json({}, 503) : tokenResponse(2)), api: () => json(ME) },
      { expiresAt: T0 - 1 },
    );
    expect((await providerError(client.get("me"))).kind).toBe("unavailable");
    expect(await client.get("me")).toEqual(ME);
  });

  test("a 401 refreshes once and retries; a second 401 is an auth error", async () => {
    let api = 0;
    const { client, fetch } = setup({
      token: () => tokenResponse(1),
      api: () =>
        ++api === 1
          ? json({ error: { status: 401, message: "The access token expired" } }, 401)
          : json(ME),
    });
    expect(await client.get("me")).toEqual(ME);
    expect(fetch.calls.map((c) => c.url.host)).toEqual([
      "api.spotify.com",
      "accounts.spotify.com",
      "api.spotify.com",
    ]);
    expect(fetch.calls[2] && bearer(fetch.calls[2])).toBe("Bearer access-1");

    const always = setup({ token: () => tokenResponse(1), api: () => json({}, 401) });
    const err = await providerError(always.client.get("me"));
    expect(err.kind).toBe("auth");
    expect(always.fetch.calls).toHaveLength(3);
  });

  test("after 2 h idle the next call refreshes and succeeds", async () => {
    const clock = fakeClock();
    const { client, fetch } = setup(
      { token: () => tokenResponse(1), api: () => json(ME) },
      { expiresAt: T0 + HOUR },
      clock,
    );
    await client.get("me");
    expect(fetch.calls).toHaveLength(1);
    clock.t += 2 * HOUR;
    expect(await client.get("me")).toEqual(ME);
    expect(fetch.calls.map((c) => c.url.host)).toEqual([
      "api.spotify.com",
      "accounts.spotify.com",
      "api.spotify.com",
    ]);
    expect(client.tokens().expiresAt).toBe(T0 + 3 * HOUR);
  });
});

describe("request errors", () => {
  test("429 waits for Retry-After and retries", async () => {
    let n = 0;
    const { client, clock, fetch } = setup({
      api: () =>
        ++n === 1
          ? json({ error: { status: 429, message: "Too many requests" } }, 429, {
              "retry-after": "2",
            })
          : json(ME),
    });
    expect(await client.get("me")).toEqual(ME);
    expect(clock.sleeps).toEqual([2000]);
    expect(fetch.calls).toHaveLength(2);
  });

  test("persistent 429 gives up with rate-limited after a few retries", async () => {
    const { client, fetch } = setup({ api: () => json({}, 429, { "retry-after": "1" }) });
    const err = await providerError(client.get("me"));
    expect(err.kind).toBe("rate-limited");
    expect(err.retryAfterMs).toBe(1000);
    expect(fetch.calls).toHaveLength(4);
  });

  test("QUOTA_EXCEEDED and long Retry-After aren't retried", async () => {
    const quota = setup({
      api: () =>
        json(
          { error: { status: 429, message: "Too many requests", reason: "QUOTA_EXCEEDED" } },
          429,
          {
            "retry-after": "5",
          },
        ),
    });
    const err = await providerError(quota.client.get("me"));
    expect(err.kind).toBe("rate-limited");
    expect(err.message).toContain("quota");
    expect(err.retryAfterMs).toBe(5000);
    expect(quota.fetch.calls).toHaveLength(1);

    const long = setup({ api: () => json({}, 429, { "retry-after": "3600" }) });
    expect((await providerError(long.client.get("me"))).retryAfterMs).toBe(3_600_000);
    expect(long.clock.sleeps).toEqual([]);
  });

  test("403 is forbidden", async () => {
    const { client, fetch } = setup({
      api: () => json({ error: { status: 403, message: "Insufficient client scope" } }, 403),
    });
    const err = await providerError(client.get("me/top/tracks"));
    expect(err.kind).toBe("forbidden");
    expect(err.status).toBe(403);
    expect(err.message).toContain("Insufficient client scope");
    expect(fetch.calls).toHaveLength(1);
  });

  test("5xx backs off and retries, then gives up as unavailable", async () => {
    let n = 0;
    const flaky = setup({ api: () => (++n === 1 ? json({}, 502) : json(ME)) });
    expect(await flaky.client.get("me")).toEqual(ME);
    expect(flaky.clock.sleeps).toHaveLength(1);

    const down = setup({ api: () => json({}, 503) });
    const err = await providerError(down.client.get("me"));
    expect(err.kind).toBe("unavailable");
    expect(err.status).toBe(503);
    expect(down.fetch.calls).toHaveLength(4);
  });

  test("writes send JSON bodies; empty answers are undefined", async () => {
    const { client, fetch } = setup({ api: () => new Response("", { status: 200 }) });
    expect(
      await client.request("DELETE", "playlists/x/items", { body: { items: [{ uri: "u" }] } }),
    ).toBeUndefined();
    expect(fetch.calls[0]?.method).toBe("DELETE");
    expect(fetch.calls[0]?.body).toEqual({ items: [{ uri: "u" }] });
    expect(fetch.calls[0]?.headers.get("content-type")).toBe("application/json");
  });

  test("a POST that fails with 5xx isn't resent (it may have been applied); DELETE is", async () => {
    const post = setup({ api: () => json({}, 502) });
    const err = await providerError(post.client.request("POST", "playlists/x/items", { body: {} }));
    expect(err.kind).toBe("unavailable");
    expect(post.fetch.calls).toHaveLength(1);

    let n = 0;
    const del = setup({ api: () => (++n === 1 ? json({}, 503) : json({ snapshot_id: "s" })) });
    expect(await del.client.request("DELETE", "playlists/x/items", { body: {} })).toEqual({
      snapshot_id: "s",
    });
    expect(del.fetch.calls).toHaveLength(2);
  });

  test("network failures and bad JSON", async () => {
    const net = setup({
      api: () => {
        throw new TypeError("connection refused");
      },
    });
    expect((await providerError(net.client.get("me"))).kind).toBe("network");
    const bad = setup({ api: () => new Response("<html>", { status: 200 }) });
    expect((await providerError(bad.client.get("me"))).kind).toBe("parse");
  });

  test("absolute cursors must point at the Web API", async () => {
    const { client, fetch } = setup({ api: () => json(ME) });
    await client.get("https://api.spotify.com/v1/me/tracks?offset=50&limit=50");
    expect(fetch.calls[0]?.url.href).toBe(
      "https://api.spotify.com/v1/me/tracks?offset=50&limit=50",
    );
    expect((await providerError(client.get("https://evil.example/v1/me"))).kind).toBe("parse");
    expect((await providerError(client.get("../v2/me"))).kind).toBe("parse");
    expect(fetch.calls).toHaveLength(1);
  });

  test("requests go through the rate limiter", async () => {
    const clock = fakeClock();
    const fetch = fakeFetch({ api: () => json(ME) });
    const client = createSpotifyApiClient({
      tokens: tokens({ expiresAt: T0 + 10 * HOUR }),
      onTokens: () => {},
      fetch,
      clock,
      rateLimit: { requests: 2, windowMs: 1000, jitterMs: 0 },
    });
    await Promise.all([client.get("me"), client.get("me"), client.get("me")]);
    expect(clock.sleeps).toEqual([1000]);
  });
});
