/** An in-memory stand-in for the spotify-web endpoints (server time, token, client token, GraphQL) and a fake clock. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as v from "valibot";
import type { FetchLike } from "../../../src/core/net/http.ts";
import type { Clock } from "../../../src/core/net/ratelimit.ts";
import type { SpotifyManifest } from "../../../src/providers/spotify-web/manifest.ts";

export const T0 = 1_800_000_000_000;
export const HOUR = 3_600_000;

export const MANIFEST: SpotifyManifest = {
  schema: 1,
  updated: "2026-12-21",
  clientVersion: "1.2.3.test",
  totp: [{ v: 61, s: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" }],
  ops: {
    profileAttributes: "a".repeat(64),
    libraryV3: "b".repeat(64),
    fetchPlaylist: "c".repeat(64),
    fetchLibraryTracks: "d".repeat(64),
    getTrack: "e".repeat(64),
    addToLibrary: "f".repeat(64),
    removeFromLibrary: "f".repeat(64),
    addToPlaylist: "0".repeat(64),
    removeFromPlaylist: "0".repeat(64),
    searchTracks: "1".repeat(64),
  },
};

const FIXTURES = join(import.meta.dir, "../../fixtures/gql");
const GqlBody = v.object({
  operationName: v.string(),
  variables: v.record(v.string(), v.unknown()),
  extensions: v.unknown(),
});

/** `data` of a recorded/hand-written GraphQL fixture. */
export function fixtureData(op: string): unknown {
  const file: unknown = JSON.parse(readFileSync(join(FIXTURES, `${op}.json`), "utf8"));
  if (!file || typeof file !== "object" || !("data" in file))
    throw new Error(`fixture ${op} has no data`);
  return file.data;
}

export class FakeClock implements Clock {
  t = T0;
  now = () => this.t;
  sleep = async (ms: number) => {
    this.t += ms;
  };
  advance(ms: number): void {
    this.t += ms;
  }
}

export interface GqlCall {
  op: string;
  variables: Record<string, unknown>;
  authorization: string | null;
  clientToken: string | null;
}

/** A POST to the spclient playlist service. */
export interface PlaylistApiCall {
  path: string;
  body: unknown;
  authorization: string | null;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export class FakeSpotify {
  readonly clock = new FakeClock();
  readonly tokenUrls: URL[] = [];
  readonly tokenCookies: (string | null)[] = [];
  readonly gqlCalls: GqlCall[] = [];
  clientTokenRequests = 0;
  /** Token endpoint; `n` counts from 1. Default: a valid 1 h token named `tok-<n>`. */
  token: (n: number, url: URL) => Response = (n) =>
    json({
      clientId: "fakeclientid",
      accessToken: `tok-${n}`,
      accessTokenExpirationTimestampMs: this.clock.now() + HOUR,
      isAnonymous: false,
    });
  clientTokenTtlS = 1_209_600;
  /** GraphQL endpoint; default serves `test/fixtures/gql/<op>.json`. */
  gql: (call: GqlCall, n: number) => Response = (call) => json({ data: fixtureData(call.op) });
  readonly playlistApiCalls: PlaylistApiCall[] = [];
  /** spclient playlist service; default: 404. */
  playlistApi: (call: PlaylistApiCall) => Response = () => json({}, 404);

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const headers = new Headers(init?.headers);
    switch (`${url.host}${url.pathname}`) {
      case "open.spotify.com/api/server-time":
        return json({ serverTime: Math.floor(this.clock.now() / 1000) });
      case "open.spotify.com/api/token":
        this.tokenUrls.push(url);
        this.tokenCookies.push(headers.get("cookie"));
        return this.token(this.tokenUrls.length, url);
      case "clienttoken.spotify.com/v1/clienttoken":
        this.clientTokenRequests++;
        return json({
          response_type: "RESPONSE_GRANTED_TOKEN_RESPONSE",
          granted_token: {
            token: `client-${this.clientTokenRequests}`,
            expires_after_seconds: this.clientTokenTtlS,
            refresh_after_seconds: this.clientTokenTtlS - 3600,
            domains: [],
          },
        });
      case "api-partner.spotify.com/pathfinder/v2/query": {
        const body = v.parse(GqlBody, JSON.parse(String(init?.body)));
        const call: GqlCall = {
          op: body.operationName,
          variables: body.variables,
          authorization: headers.get("authorization"),
          clientToken: headers.get("client-token"),
        };
        this.gqlCalls.push(call);
        return this.gql(call, this.gqlCalls.length);
      }
      default: {
        const prefix = "spclient.wg.spotify.com/playlist/v2/";
        const at = `${url.host}${url.pathname}`;
        if (init?.method === "POST" && at.startsWith(prefix)) {
          const call: PlaylistApiCall = {
            path: `/${at.slice(prefix.length)}`,
            body: JSON.parse(String(init.body)),
            authorization: headers.get("authorization"),
          };
          this.playlistApiCalls.push(call);
          return this.playlistApi(call);
        }
        throw new Error(`unexpected request ${url.href}`);
      }
    }
  };
}
