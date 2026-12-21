/** GraphQL persisted queries against the web player's pathfinder endpoint (PLAN §6.3). */
import * as v from "valibot";
import type { Logger } from "../../core/log.ts";
import { errorText, type FetchLike, parseRetryAfter } from "../../core/net/http.ts";
import type { Clock } from "../../core/net/ratelimit.ts";
import { ProviderError } from "../errors.ts";
import { type AccessToken, type TokenManager, USER_AGENT } from "./auth.ts";
import type { SpotifyManifest } from "./manifest.ts";

export const GQL_URL = "https://api-partner.spotify.com/pathfinder/v2/query";

export interface GqlClient {
  /** Runs persisted operation `op` and returns its `data` object. Throws `ProviderError`. */
  query(op: string, variables: Record<string, unknown>): Promise<unknown>;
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

export function createGqlClient(opts: GqlClientOptions): GqlClient {
  const { clock, log } = opts;

  async function post(op: string, body: string, token: AccessToken): Promise<Response> {
    const clientToken = await opts.tokens.clientToken();
    await opts.acquire();
    try {
      return await opts.fetch(GQL_URL, {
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
      throw new ProviderError("spotify-web", "network", `Spotify ${op} failed: ${errorText(e)}`, {
        cause: e,
      });
    }
  }

  async function query(op: string, variables: Record<string, unknown>): Promise<unknown> {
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

    const token = await opts.tokens.accessToken();
    let res = await post(op, body, token);
    if (res.status === 401) {
      log.debug("spotify-web: GraphQL 401, refreshing the access token", { op });
      res = await post(op, body, await opts.tokens.refresh(token));
      if (res.status === 401)
        throw new ProviderError(
          "spotify-web",
          "auth",
          `Spotify rejected the access token (${op})`,
          {
            status: 401,
          },
        );
    }
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
      throw new ProviderError("spotify-web", "rate-limited", `Spotify ${op}: rate-limited`, {
        status: 429,
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      });
    }
    if (!res.ok)
      throw new ProviderError(
        "spotify-web",
        res.status === 403 ? "forbidden" : "unavailable",
        `Spotify ${op}: HTTP ${res.status}`,
        { status: res.status },
      );

    let json: unknown;
    try {
      json = await res.json();
    } catch (e) {
      throw new ProviderError("spotify-web", "parse", `Spotify ${op}: response isn't JSON`, {
        cause: e,
      });
    }
    const parsed = v.safeParse(GqlResponse, json);
    if (!parsed.success)
      throw new ProviderError("spotify-web", "parse", `Spotify ${op}: unexpected response shape`);
    const { data, errors } = parsed.output;
    if (errors?.length) {
      const messages = errors.map((e) => e.message ?? "unknown error").join("; ");
      if (data === undefined || data === null)
        throw new ProviderError("spotify-web", "unavailable", `Spotify ${op}: ${messages}`);
      log.debug("spotify-web: GraphQL partial errors", { op, messages });
    }
    if (data === undefined || data === null || typeof data !== "object")
      throw new ProviderError("spotify-web", "parse", `Spotify ${op}: response has no data`);
    return data;
  }

  return { query };
}
