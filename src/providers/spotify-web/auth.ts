/**
 * spotify-web credentials (PLAN §6.3): the web player access token, obtained from `open.spotify.com/api/token` with a
 * TOTP over the manifest's newest secret and the user's `sp_dc` cookie, and the client token GraphQL requires.
 */
import * as v from "valibot";
import type { Logger } from "../../core/log.ts";
import { errorText, type FetchLike, parseRetryAfter } from "../../core/net/http.ts";
import type { Clock } from "../../core/net/ratelimit.ts";
import { type Cookie, cookieHeader } from "../../tools/cookies.ts";
import { ProviderError } from "../errors.ts";
import type { SpotifyManifest } from "./manifest.ts";
import { base32Decode, totp } from "./totp.ts";

export const SERVER_TIME_URL = "https://open.spotify.com/api/server-time";
export const TOKEN_URL = "https://open.spotify.com/api/token";
export const CLIENT_TOKEN_URL = "https://clienttoken.spotify.com/v1/clienttoken";
/** The private endpoints answer browsers; a desktop Chrome UA is what the web player sends. */
export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/** Refresh the access token this long before it expires. */
export const REFRESH_BEFORE_MS = 5 * 60_000;
/**
 * Minimum spacing between two token fetches. A token that comes back already expired (or a 401 right after a
 * refresh) is reused or waited out instead of refetched, so a broken server can't drive a tight refresh loop.
 */
export const MIN_REFRESH_INTERVAL_MS = 15_000;
/** Refetch the client token this long before the service says it expires. */
const CLIENT_TOKEN_MARGIN_MS = 60_000;

export interface AccessToken {
  value: string;
  clientId: string;
  /** Epoch ms (the service's clock). */
  expiresAt: number;
  anonymous: boolean;
}

export interface TokenManager {
  /** A usable access token; refreshed about 5 min before expiry, one refresh at a time. */
  accessToken(): Promise<AccessToken>;
  /** A new access token after the service rejected `stale`; callers that raced share one refresh. */
  refresh(stale: AccessToken): Promise<AccessToken>;
  /** The GraphQL client token, cached until it expires. */
  clientToken(): Promise<string>;
}

export interface TokenManagerOptions {
  cookies: Cookie[];
  manifest: () => SpotifyManifest;
  /** Fetches a newer manifest; called once when the token endpoint rejects the TOTP (HTTP 400/401). */
  reloadManifest?: () => Promise<SpotifyManifest | null>;
  fetch: FetchLike;
  clock: Clock;
  /** Rate limiter shared with the GraphQL client. */
  acquire: () => Promise<void>;
  log: Logger;
}

const ServerTime = v.looseObject({ serverTime: v.number() });
const TokenResponse = v.looseObject({
  accessToken: v.pipe(v.string(), v.minLength(1)),
  accessTokenExpirationTimestampMs: v.number(),
  clientId: v.string(),
  isAnonymous: v.boolean(),
});
const ClientTokenResponse = v.looseObject({
  granted_token: v.looseObject({
    token: v.pipe(v.string(), v.minLength(1)),
    expires_after_seconds: v.number(),
    refresh_after_seconds: v.optional(v.number()),
  }),
});

const REJECTED_TOTP: Record<number, true> = { 400: true, 401: true };

export function createTokenManager(opts: TokenManagerOptions): TokenManager {
  const { clock, log } = opts;
  const hasSession = opts.cookies.some((c) => c.name === "sp_dc");
  const deviceId = crypto.randomUUID().replaceAll("-", "");

  let token: AccessToken | undefined;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<AccessToken> | undefined;
  let client: { value: string; refreshAt: number } | undefined;
  let clientInflight: Promise<string> | undefined;

  async function send(url: string, init: RequestInit): Promise<Response> {
    await opts.acquire();
    try {
      return await opts.fetch(url, init);
    } catch (e) {
      throw new ProviderError("spotify-web", "network", `Spotify request failed: ${errorText(e)}`, {
        cause: e,
      });
    }
  }

  function statusError(what: string, res: Response): ProviderError {
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
      return new ProviderError("spotify-web", "rate-limited", `${what}: rate-limited`, {
        status: 429,
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      });
    }
    return new ProviderError("spotify-web", "unavailable", `${what}: HTTP ${res.status}`, {
      status: res.status,
    });
  }

  async function json<T>(
    what: string,
    res: Response,
    schema: v.GenericSchema<unknown, T>,
  ): Promise<T> {
    let body: unknown;
    try {
      body = await res.json();
    } catch (e) {
      throw new ProviderError("spotify-web", "parse", `${what}: response isn't JSON`, { cause: e });
    }
    const parsed = v.safeParse(schema, body);
    if (!parsed.success)
      throw new ProviderError("spotify-web", "parse", `${what}: unexpected response shape`, {
        cause: new v.ValiError(parsed.issues),
      });
    return parsed.output;
  }

  async function requestToken(m: SpotifyManifest): Promise<Response> {
    const secret = m.totp[0];
    if (!secret)
      throw new ProviderError("spotify-web", "unavailable", "manifest has no TOTP secret");
    const key = base32Decode(secret.s);
    const st = await send(SERVER_TIME_URL, { headers: { "user-agent": USER_AGENT } });
    if (!st.ok) throw statusError("Spotify server time", st);
    const { serverTime } = await json("Spotify server time", st, ServerTime);
    const url = new URL(TOKEN_URL);
    url.searchParams.set("reason", "init");
    url.searchParams.set("productType", "web-player");
    url.searchParams.set("totp", totp(key, clock.now()));
    url.searchParams.set("totpServer", totp(key, serverTime * 1000));
    url.searchParams.set("totpVer", String(secret.v));
    const headers: Record<string, string> = {
      "user-agent": USER_AGENT,
      accept: "application/json",
    };
    const cookie = cookieHeader(opts.cookies, url, clock.now());
    if (cookie) headers.cookie = cookie;
    return send(url.href, { headers });
  }

  async function fetchAccessToken(): Promise<AccessToken> {
    let res = await requestToken(opts.manifest());
    if (REJECTED_TOTP[res.status] && opts.reloadManifest) {
      log.warn("spotify-web: token endpoint rejected the TOTP; reloading the manifest", {
        status: res.status,
      });
      const fresh = await opts.reloadManifest();
      if (fresh) res = await requestToken(fresh);
    }
    if (REJECTED_TOTP[res.status])
      throw new ProviderError(
        "spotify-web",
        "unavailable",
        `Spotify token endpoint rejected the request (HTTP ${res.status}); the spotify-web manifest may be outdated`,
        { status: res.status },
      );
    if (!res.ok) throw statusError("Spotify access token", res);
    const body = await json("Spotify access token", res, TokenResponse);
    if (body.isAnonymous && hasSession)
      throw new ProviderError(
        "spotify-web",
        "auth",
        "Spotify session cookie (sp_dc) is no longer valid; log in again",
      );
    log.debug("spotify-web: access token refreshed", {
      anonymous: body.isAnonymous,
      expiresInS: Math.round((body.accessTokenExpirationTimestampMs - clock.now()) / 1000),
    });
    return {
      value: body.accessToken,
      clientId: body.clientId,
      expiresAt: body.accessTokenExpirationTimestampMs,
      anonymous: body.isAnonymous,
    };
  }

  function refreshNow(): Promise<AccessToken> {
    inflight ??= (async () => {
      const wait = lastAttemptAt + MIN_REFRESH_INTERVAL_MS - clock.now();
      if (wait > 0) await clock.sleep(wait);
      try {
        const next = await fetchAccessToken();
        if (token && token.clientId !== next.clientId) client = undefined;
        token = next;
        return next;
      } finally {
        lastAttemptAt = clock.now();
        inflight = undefined;
      }
    })();
    return inflight;
  }

  async function accessToken(): Promise<AccessToken> {
    if (inflight) return inflight;
    const now = clock.now();
    if (
      token &&
      (now < token.expiresAt - REFRESH_BEFORE_MS || now - lastAttemptAt < MIN_REFRESH_INTERVAL_MS)
    )
      return token;
    return refreshNow();
  }

  async function refresh(stale: AccessToken): Promise<AccessToken> {
    if (inflight) return inflight;
    if (token && token.value !== stale.value) return token;
    return refreshNow();
  }

  async function fetchClientToken(): Promise<string> {
    const at = await accessToken();
    const res = await send(CLIENT_TOKEN_URL, {
      method: "POST",
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_data: {
          client_version: opts.manifest().clientVersion,
          client_id: at.clientId,
          js_sdk_data: {
            device_brand: "unknown",
            device_model: "unknown",
            os: "linux",
            os_version: "unknown",
            device_id: deviceId,
            device_type: "computer",
          },
        },
      }),
    });
    if (!res.ok) throw statusError("Spotify client token", res);
    const { granted_token: g } = await json("Spotify client token", res, ClientTokenResponse);
    const expiresMs = g.expires_after_seconds * 1000 - CLIENT_TOKEN_MARGIN_MS;
    const refreshMs =
      g.refresh_after_seconds === undefined
        ? expiresMs
        : Math.min(expiresMs, g.refresh_after_seconds * 1000);
    client = {
      value: g.token,
      refreshAt: clock.now() + Math.max(MIN_REFRESH_INTERVAL_MS, refreshMs),
    };
    return g.token;
  }

  function clientToken(): Promise<string> {
    if (client && clock.now() < client.refreshAt) return Promise.resolve(client.value);
    clientInflight ??= fetchClientToken().finally(() => {
      clientInflight = undefined;
    });
    return clientInflight;
  }

  return { accessToken, refresh, clientToken };
}
