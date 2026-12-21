/**
 * Spotify Web API request helper (PLAN §6.4, §23): bearer auth with single-flight token refresh, a conservative token
 * bucket (the Personal-tier quota is shared by every Client ID of the developer account), `Retry-After` on 429 and
 * bounded backoff on 5xx. A dead refresh token (`invalid_grant`) poisons the client: every later call fails fast with
 * the same `auth` error and no request.
 */
import * as v from "valibot";
import type { Logger } from "../../core/log.ts";
import { nullLogger } from "../../core/log.ts";
import { backoffDelay, errorText, type FetchLike, parseRetryAfter } from "../../core/net/http.ts";
import {
  type Clock,
  createRateLimiter,
  type RateLimit,
  realClock,
} from "../../core/net/ratelimit.ts";
import { ProviderError } from "../errors.ts";
import { postToken, type SpotifyApiTokens, type TokenResponse } from "./pkce.ts";

export const API_BASE = "https://api.spotify.com/v1/";

/** ≤ 5 req/s: well under Spotify's short-window limit, and the quota is shared across the developer's apps. */
export const DEFAULT_RATE_LIMIT: RateLimit = { requests: 5, windowMs: 1000, jitterMs: 100 };
/** Writes are additionally paced to ≤ 1 req/s: bursts of library edits are what Spotify's abuse checks look at. */
export const DEFAULT_WRITE_RATE_LIMIT: RateLimit = { requests: 1, windowMs: 1000, jitterMs: 250 };

/** Refresh when the access token has less than this left. */
const REFRESH_MARGIN_MS = 60_000;
/** 429 retries honouring `Retry-After` before giving up with `rate-limited`. */
const MAX_RATE_RETRIES = 3;
/** Waits longer than this aren't slept through; the caller gets `rate-limited` with `retryAfterMs`. */
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_SERVER_RETRIES = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;

export interface SpotifyApiClientOptions {
  tokens: SpotifyApiTokens;
  /** Called with every refreshed token set so the owner can persist it (refresh tokens may rotate). */
  onTokens: (t: SpotifyApiTokens) => void | Promise<void>;
  fetch?: FetchLike;
  log?: Logger;
  clock?: Clock;
  rateLimit?: RateLimit;
  /** Extra pacing for non-GET requests, on top of `rateLimit`. */
  writeRateLimit?: RateLimit;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export type Query = Record<string, string | number>;

export interface SpotifyApiClient {
  /**
   * GETs a Web API path (relative to `/v1/`, e.g. `me/tracks`) or an absolute `https://api.spotify.com/v1/…` URL
   * (a paging `next`) and returns the JSON body. Non-2xx statuses throw `ProviderError` (404 → `unavailable` with
   * `status: 404`).
   */
  get(path: string, query?: Query): Promise<unknown>;
  /**
   * Any Web API request; `body` is sent as JSON. Returns the JSON body, or undefined when a write answers with an
   * empty one. Errors as for `get`; 5xx is only retried for idempotent methods (a failed POST may have been applied).
   */
  request(
    method: HttpMethod,
    path: string,
    opts?: { query?: Query; body?: unknown },
  ): Promise<unknown>;
  /** The current token set (after any refresh). */
  tokens(): SpotifyApiTokens;
}

const ApiErrorSchema = v.object({
  error: v.object({ message: v.optional(v.string()), reason: v.optional(v.string()) }),
});

export function createSpotifyApiClient(opts: SpotifyApiClientOptions): SpotifyApiClient {
  const log = opts.log ?? nullLogger;
  const clock = opts.clock ?? realClock;
  const transport = opts.fetch ?? fetch;
  const acquire = createRateLimiter(opts.rateLimit ?? DEFAULT_RATE_LIMIT, clock);
  const acquireWrite = createRateLimiter(opts.writeRateLimit ?? DEFAULT_WRITE_RATE_LIMIT, clock);
  let current = opts.tokens;
  let refreshing: Promise<void> | undefined;
  /** Set once the refresh token is rejected; no request is made after that. */
  let dead: ProviderError | undefined;

  async function doRefresh(): Promise<void> {
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
      client_id: current.clientId,
    });
    let tok: TokenResponse;
    try {
      tok = await postToken(transport, form, clock.now());
    } catch (e) {
      if (e instanceof ProviderError && e.kind === "auth") dead = e;
      throw e;
    }
    current = {
      ...current,
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token ?? current.refreshToken,
      expiresAt: clock.now() + tok.expires_in * 1000,
      scope: tok.scope ?? current.scope,
    };
    log.debug("spotify-api: access token refreshed", { rotated: tok.refresh_token !== undefined });
    try {
      await opts.onTokens(current);
    } catch (e) {
      log.error("spotify-api: persisting refreshed tokens failed", { error: errorText(e) });
    }
  }

  /** Single-flight: concurrent callers share one refresh request. */
  function refresh(): Promise<void> {
    if (dead) return Promise.reject(dead);
    refreshing ??= doRefresh().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  async function accessToken(): Promise<string> {
    if (dead) throw dead;
    if (current.expiresAt - clock.now() < REFRESH_MARGIN_MS) await refresh();
    return current.accessToken;
  }

  function resolveUrl(path: string, query?: Query): URL {
    const url = new URL(path, API_BASE);
    if (!url.href.startsWith(API_BASE)) {
      // Cursors are `next` URLs; never send the bearer token anywhere but the Web API.
      throw new ProviderError("spotify-api", "parse", "Spotify Web API: invalid page cursor");
    }
    for (const [k, val] of Object.entries(query ?? {})) url.searchParams.set(k, String(val));
    return url;
  }

  async function request(
    method: HttpMethod,
    path: string,
    { query, body }: { query?: Query; body?: unknown } = {},
  ): Promise<unknown> {
    const url = resolveUrl(path, query);
    const op = url.pathname.replace(/^\/v1\//, "");
    const write = method !== "GET";
    const payload = body === undefined ? undefined : JSON.stringify(body);
    let refreshed = false;
    let rateRetries = 0;
    let serverRetries = 0;
    for (;;) {
      const token = await accessToken();
      if (write) await acquireWrite();
      await acquire();
      let res: Response;
      try {
        res = await transport(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            ...(payload !== undefined && { "content-type": "application/json" }),
          },
          ...(payload !== undefined && { body: payload }),
        });
      } catch (e) {
        throw new ProviderError(
          "spotify-api",
          "network",
          `Spotify Web API request failed: ${errorText(e)}`,
          {
            cause: e,
          },
        );
      }
      if (res.ok) {
        try {
          const text = await res.text();
          // Library writes answer 200 with an empty body.
          if (write && text.trim() === "") return undefined;
          return JSON.parse(text);
        } catch (e) {
          throw new ProviderError("spotify-api", "parse", `Spotify ${op}: invalid JSON`, {
            cause: e,
            status: res.status,
          });
        }
      }

      const text = await res.text().catch(() => "");
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      const body = v.safeParse(ApiErrorSchema, json);
      // Some errors are plain text, e.g. a 403 for an account not added to a development-mode app:
      // "Check settings on developer.spotify.com/dashboard, the user may not be registered."
      const message = body.success
        ? body.output.error.message
        : json === undefined && text.trim()
          ? text.trim().slice(0, 200)
          : undefined;
      const detail = message ? `: ${message}` : "";
      const status = res.status;

      if (status === 401) {
        if (!refreshed) {
          refreshed = true;
          // Another request may have refreshed already; only refresh if we sent the current token.
          if (current.accessToken === token) await refresh();
          continue;
        }
        throw new ProviderError(
          "spotify-api",
          "auth",
          `Spotify rejected the access token${detail}`,
          { status },
        );
      }
      if (status === 403) {
        throw new ProviderError("spotify-api", "forbidden", `Spotify ${op}: forbidden${detail}`, {
          status,
        });
      }
      if (status === 429) {
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
        const quota = body.success && body.output.error.reason === "QUOTA_EXCEEDED";
        const wait = retryAfterMs ?? 1000;
        if (!quota && rateRetries < MAX_RATE_RETRIES && wait <= MAX_RETRY_AFTER_MS) {
          rateRetries++;
          log.debug("spotify-api: rate limited, retrying", { op, waitMs: wait });
          await clock.sleep(wait);
          continue;
        }
        throw new ProviderError(
          "spotify-api",
          "rate-limited",
          quota ? "Spotify Web API quota exceeded" : "Spotify Web API rate limit (HTTP 429)",
          { status, ...(retryAfterMs !== undefined && { retryAfterMs }) },
        );
      }
      if (status >= 500 && method !== "POST" && serverRetries < MAX_SERVER_RETRIES) {
        const wait = backoffDelay(serverRetries++, BACKOFF_BASE_MS, BACKOFF_MAX_MS);
        log.debug("spotify-api: server error, retrying", { op, status, waitMs: Math.round(wait) });
        await clock.sleep(wait);
        continue;
      }
      throw new ProviderError(
        "spotify-api",
        "unavailable",
        `Spotify ${method} ${op}: HTTP ${status}${detail}`,
        {
          status,
        },
      );
    }
  }

  return {
    get: (path, query) => request("GET", path, query && { query }),
    request,
    tokens: () => current,
  };
}
