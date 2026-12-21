import type { FetchLike } from "../../../src/core/net/http.ts";
import type { Clock } from "../../../src/core/net/ratelimit.ts";
import type { SpotifyApiTokens } from "../../../src/providers/spotify-api/pkce.ts";

export const NO_LIMIT = { requests: 1000, windowMs: 1, jitterMs: 0 };
export const T0 = Date.UTC(2026, 11, 1);
export const HOUR = 3_600_000;

/** Clock whose sleeps advance time instantly and are recorded. */
export function fakeClock(start = T0): Clock & { t: number; sleeps: number[] } {
  const c = {
    t: start,
    sleeps: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.sleeps.push(ms);
      c.t += ms;
    },
  };
  return c;
}

export function tokens(over: Partial<SpotifyApiTokens> = {}): SpotifyApiTokens {
  return {
    clientId: "fake-client-id",
    accessToken: "access-0",
    refreshToken: "refresh-0",
    expiresAt: T0 + HOUR,
    issuedAt: T0 - 10 * 24 * HOUR,
    scope: "user-library-read playlist-read-private",
    ...over,
  };
}

export interface Recorded {
  method: string;
  url: URL;
  headers: Headers;
  form?: URLSearchParams;
  /** Parsed JSON request body. */
  body?: unknown;
}

export type Route = (req: Recorded) => Response | Promise<Response>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Fake fetch: the token endpoint goes to `token`, Web API calls to `api`; every request is recorded. */
export function fakeFetch(routes: {
  token?: Route;
  api?: Route;
}): FetchLike & { calls: Recorded[] } {
  const calls: Recorded[] = [];
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const req: Recorded = {
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
    };
    if (init?.body instanceof URLSearchParams) req.form = new URLSearchParams(init.body);
    if (typeof init?.body === "string") req.body = JSON.parse(init.body);
    calls.push(req);
    const route = url.host === "accounts.spotify.com" ? routes.token : routes.api;
    if (!route) throw new Error(`unexpected request ${req.method} ${url.href}`);
    return route(req);
  };
  return Object.assign(f, { calls });
}

export function tokenResponse(n: number, rotate = true): Response {
  return json({
    access_token: `access-${n}`,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "user-library-read playlist-read-private",
    ...(rotate && { refresh_token: `refresh-${n}` }),
  });
}

export async function fixture(name: string): Promise<unknown> {
  return Bun.file(new URL(`../../fixtures/webapi/${name}.json`, import.meta.url)).json();
}
