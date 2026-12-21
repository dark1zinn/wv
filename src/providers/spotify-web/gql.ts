/**
 * The web player's private APIs (PLAN §6.3): GraphQL persisted queries against the pathfinder endpoint, and the
 * spclient playlist service the web player uses to create playlists.
 */
import * as v from "valibot";
import type { Logger } from "../../core/log.ts";
import { errorText, type FetchLike, parseRetryAfter } from "../../core/net/http.ts";
import type { Clock } from "../../core/net/ratelimit.ts";
import { ProviderError, type ProviderErrorKind } from "../errors.ts";
import { type AccessToken, type TokenManager, USER_AGENT } from "./auth.ts";
import type { SpotifyManifest } from "./manifest.ts";

export const GQL_URL = "https://api-partner.spotify.com/pathfinder/v2/query";
/** The spclient playlist service (`/playlist`, `/user/{username}/rootlist/changes`). */
export const PLAYLIST_API_URL = "https://spclient.wg.spotify.com/playlist/v2";

export interface GqlClient {
  /** Runs persisted operation `op` and returns its `data` object. Throws `ProviderError`. */
  query(op: string, variables: Record<string, unknown>): Promise<unknown>;
  /** Like `query`, but any GraphQL error fails it, even next to partial data. */
  mutate(op: string, variables: Record<string, unknown>): Promise<unknown>;
  /** POSTs JSON to `PLAYLIST_API_URL + path` with the same credentials; returns the parsed response body. */
  playlistApi(path: string, body: unknown): Promise<unknown>;
}

export interface GqlClientOptions {
  tokens: TokenManager;
  manifest: () => SpotifyManifest;
  fetch: FetchLike;
  clock: Clock;
  /** Rate limiter shared with the token manager. */
  acquire: () => Promise<void>;
  log: Logger;
}

const GqlResponse = v.looseObject({
  data: v.optional(v.unknown()),
  errors: v.optional(v.array(v.looseObject({ message: v.optional(v.string()) }))),
});

const FORBIDDEN_RE = /forbidden|permission|not allowed|unauthori[sz]ed|upstream status: 403\b/i;

/**
 * The error kind of a Spotify error message: edit-permission failures (`… upstream status: 403`, "forbidden",
 * "permission denied") are `forbidden`, a throttled upstream is `rate-limited`, anything else `unavailable`.
 */
export function errorKindOf(message: string): ProviderErrorKind {
  if (FORBIDDEN_RE.test(message)) return "forbidden";
  if (/upstream status: 429\b|rate.?limit/i.test(message)) return "rate-limited";
  return "unavailable";
}

export function createGqlClient(opts: GqlClientOptions): GqlClient {
  const { clock, log } = opts;

  async function post(
    what: string,
    url: string,
    body: string,
    token: AccessToken,
  ): Promise<Response> {
    const clientToken = await opts.tokens.clientToken();
    await opts.acquire();
    try {
      return await opts.fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token.value}`,
          "client-token": clientToken,
          "app-platform": "WebPlayer",
          "spotify-app-version": opts.manifest().clientVersion,
          "content-type": "application/json;charset=UTF-8",
          accept: "application/json",
          "user-agent": USER_AGENT,
        },
        body,
      });
    } catch (e) {
      throw new ProviderError("spotify-web", "network", `Spotify ${what} failed: ${errorText(e)}`, {
        cause: e,
      });
    }
  }

  /** POSTs `body` (refreshing the token once on 401), maps HTTP failures and returns the JSON response. */
  async function send(what: string, url: string, body: string): Promise<unknown> {
    const token = await opts.tokens.accessToken();
    let res = await post(what, url, body, token);
    if (res.status === 401) {
      log.debug("spotify-web: HTTP 401, refreshing the access token", { what });
      res = await post(what, url, body, await opts.tokens.refresh(token));
      if (res.status === 401)
        throw new ProviderError(
          "spotify-web",
          "auth",
          `Spotify rejected the access token (${what})`,
          {
            status: 401,
          },
        );
    }
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
      throw new ProviderError("spotify-web", "rate-limited", `Spotify ${what}: rate-limited`, {
        status: 429,
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      });
    }
    if (!res.ok)
      throw new ProviderError(
        "spotify-web",
        res.status === 403 ? "forbidden" : "unavailable",
        `Spotify ${what}: HTTP ${res.status}`,
        { status: res.status },
      );

    try {
      return await res.json();
    } catch (e) {
      throw new ProviderError("spotify-web", "parse", `Spotify ${what}: response isn't JSON`, {
        cause: e,
      });
    }
  }

  async function run(
    op: string,
    variables: Record<string, unknown>,
    strict: boolean,
  ): Promise<unknown> {
    const hash = opts.manifest().ops[op];
    if (!hash)
      throw new ProviderError(
        "spotify-web",
        "unavailable",
        `the spotify-web manifest has no hash for GraphQL operation "${op}"`,
      );
    const body = JSON.stringify({
      variables,
      operationName: op,
      extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
    });

    const parsed = v.safeParse(GqlResponse, await send(op, GQL_URL, body));
    if (!parsed.success)
      throw new ProviderError("spotify-web", "parse", `Spotify ${op}: unexpected response shape`);
    const { data, errors } = parsed.output;
    if (errors?.length) {
      const messages = errors.map((e) => e.message ?? "unknown error").join("; ");
      if (strict || data === undefined || data === null)
        throw new ProviderError("spotify-web", errorKindOf(messages), `Spotify ${op}: ${messages}`);
      log.debug("spotify-web: GraphQL partial errors", { op, messages });
    }
    if (data === undefined || data === null || typeof data !== "object")
      throw new ProviderError("spotify-web", "parse", `Spotify ${op}: response has no data`);
    return data;
  }

  return {
    query: (op, variables) => run(op, variables, false),
    mutate: (op, variables) => run(op, variables, true),
    playlistApi: (path, body) =>
      send(`playlist${path}`, `${PLAYLIST_API_URL}${path}`, JSON.stringify(body)),
  };
}
