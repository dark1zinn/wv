/**
 * The `spotify-web` account provider (PLAN §6.3): the user's Spotify library read through the web player's private
 * GraphQL API with their `sp_dc` session cookie. Every request (token and GraphQL) goes through one ≤ 4 req/s
 * jittered limiter.
 */
import type { Logger } from "../../core/log.ts";
import { nullLogger } from "../../core/log.ts";
import type { FetchLike } from "../../core/net/http.ts";
import {
  type Clock,
  createRateLimiter,
  type RateLimit,
  realClock,
} from "../../core/net/ratelimit.ts";
import type { Cookie } from "../../tools/cookies.ts";
import { ProviderError } from "../errors.ts";
import type { AccountInfo, AccountProvider, ProviderTrack } from "../types.ts";
import { createTokenManager } from "./auth.ts";
import { createGqlClient } from "./gql.ts";
import type { SpotifyManifest } from "./manifest.ts";
import {
  mapAccount,
  mapLibraryPage,
  mapLikedPage,
  mapPlaylist,
  mapPlaylistItems,
  mapTrackUnion,
  type SkipFn,
  SpotifyShapeError,
} from "./map.ts";

/** PLAN §6.3: ≤ 4 req/s, jittered. */
export const DEFAULT_RATE_LIMIT: RateLimit = { requests: 4, windowMs: 1000, jitterMs: 250 };
/** Items per page, the web player's own page size. */
export const PAGE_SIZE = 50;

const BASE62_ID = /^[0-9A-Za-z]{22}$/;

export interface SpotifyWebProviderOptions {
  /** The captured spotify.com cookies (`sp_dc`); none = an anonymous session (public data only). */
  cookies: Cookie[];
  /** The current manifest (bundled, or a newer verified one). */
  manifest: () => SpotifyManifest;
  /** Fetches a newer manifest when the token endpoint rejects the TOTP; null when there is none. */
  reloadManifest?: () => Promise<SpotifyManifest | null>;
  fetch?: FetchLike;
  log?: Logger;
  clock?: Clock;
  rateLimit?: RateLimit;
}

export interface SpotifyWebProvider extends AccountProvider {
  /** One track by base-62 id, or null when Spotify has no playable track with that id. */
  track(id: string): Promise<ProviderTrack | null>;
}

function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const n = Number(cursor);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`spotify-web: invalid cursor "${cursor}"`);
  return n;
}

export function createSpotifyWebProvider(opts: SpotifyWebProviderOptions): SpotifyWebProvider {
  const log = opts.log ?? nullLogger;
  const clock = opts.clock ?? realClock;
  const fetch = opts.fetch ?? globalThis.fetch;
  const acquire = createRateLimiter(opts.rateLimit ?? DEFAULT_RATE_LIMIT, clock);
  const tokens = createTokenManager({
    cookies: opts.cookies,
    manifest: opts.manifest,
    ...(opts.reloadManifest && { reloadManifest: opts.reloadManifest }),
    fetch,
    clock,
    acquire,
    log,
  });
  const gql = createGqlClient({ tokens, manifest: opts.manifest, fetch, clock, acquire, log });
  const skip: SkipFn = (reason, item) =>
    log.debug("spotify-web: skipped item", { reason, ...item });

  /** Runs a GraphQL op and maps its data; shape mismatches become `parse` errors. */
  async function run<T>(
    op: string,
    variables: Record<string, unknown>,
    map: (data: unknown) => T,
  ): Promise<T> {
    const data = await gql.query(op, variables);
    try {
      return map(data);
    } catch (e) {
      if (e instanceof SpotifyShapeError)
        throw new ProviderError("spotify-web", "parse", `Spotify ${op}: ${e.message}`, {
          cause: e,
        });
      throw e;
    }
  }

  let me: AccountInfo | undefined;
  async function account(): Promise<AccountInfo> {
    me = await run("profileAttributes", {}, mapAccount);
    return me;
  }
  /** The logged-in username, which decides `writable` on owned playlists; fetched once. */
  async function username(): Promise<string | undefined> {
    return (me ?? (await account())).id;
  }

  const playlistVars = (id: string, offset: number, limit: number) => ({
    uri: `spotify:playlist:${id}`,
    offset,
    limit,
    enableWatchFeedEntrypoint: false,
    includeEpisodeContentRatingsV2: false,
  });

  return {
    id: "spotify-web",
    service: "spotify",
    account,

    async myPlaylists(cursor) {
      const offset = offsetOf(cursor);
      const user = await username();
      return run(
        "libraryV3",
        {
          filters: ["Playlists"],
          order: null,
          textFilter: null,
          features: [],
          limit: PAGE_SIZE,
          offset,
          flatten: true,
          folderUri: null,
          includeFoldersWhenFlattening: true,
        },
        (data) => mapLibraryPage(data, user, offset, skip),
      );
    },

    async playlist(id) {
      const user = await username();
      return run("fetchPlaylist", playlistVars(id, 0, 1), (data) => mapPlaylist(data, user));
    },

    async playlistItems(id, cursor) {
      const offset = offsetOf(cursor);
      const page = await run("fetchPlaylist", playlistVars(id, offset, PAGE_SIZE), (data) =>
        mapPlaylistItems(data, offset, skip),
      );
      if (!page)
        throw new ProviderError("spotify-web", "unavailable", `Spotify playlist ${id} not found`);
      return page;
    },

    async likedTracks(cursor) {
      const offset = offsetOf(cursor);
      return run("fetchLibraryTracks", { offset, limit: PAGE_SIZE }, (data) =>
        mapLikedPage(data, offset, skip),
      );
    },

    async track(id) {
      if (!BASE62_ID.test(id)) return null;
      return run("getTrack", { uri: `spotify:track:${id}` }, (data) => mapTrackUnion(data, skip));
    },
  };
}
