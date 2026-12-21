/**
 * The `spotify-web` account provider (PLAN §6.3): the user's Spotify library read through the web player's private
 * GraphQL API with their `sp_dc` session cookie. Every request (token and GraphQL) goes through one ≤ 4 req/s
 * jittered limiter; writes also wait on a slower write limiter. Writes use the web player's own mutations
 * (`addToLibrary`, `addToPlaylist`, …) and, for playlist creation, its spclient playlist service.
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
import { createGqlClient, errorKindOf } from "./gql.ts";
import type { SpotifyManifest } from "./manifest.ts";
import {
  mapAccount,
  mapCreatedPlaylist,
  mapLibraryPage,
  mapLikedPage,
  mapPlaylist,
  mapPlaylistItems,
  mapSearchTracks,
  mapTrackUnion,
  mutationError,
  type SkipFn,
  SpotifyShapeError,
} from "./map.ts";

/** PLAN §6.3: ≤ 4 req/s, jittered. */
export const DEFAULT_RATE_LIMIT: RateLimit = { requests: 4, windowMs: 1000, jitterMs: 250 };
/** Pacing of writes (mutations, playlist creation) on top of the shared limiter. */
export const DEFAULT_WRITE_RATE_LIMIT: RateLimit = { requests: 1, windowMs: 1000, jitterMs: 250 };
/** Items per page, the web player's own page size. */
export const PAGE_SIZE = 50;
/** Uris/uids per library or playlist mutation. */
export const WRITE_BATCH = 50;
/** Largest search page asked for. */
export const SEARCH_LIMIT = 50;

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
  writeRateLimit?: RateLimit;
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

function chunks<T>(xs: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

const trackUri = (id: string): string => `spotify:track:${id}`;
const playlistUri = (id: string): string => `spotify:playlist:${id}`;

export function createSpotifyWebProvider(opts: SpotifyWebProviderOptions): SpotifyWebProvider {
  const log = opts.log ?? nullLogger;
  const clock = opts.clock ?? realClock;
  const fetch = opts.fetch ?? globalThis.fetch;
  const acquire = createRateLimiter(opts.rateLimit ?? DEFAULT_RATE_LIMIT, clock);
  const acquireWrite = createRateLimiter(opts.writeRateLimit ?? DEFAULT_WRITE_RATE_LIMIT, clock);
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
    kind: "query" | "mutate" = "query",
  ): Promise<T> {
    const data = await gql[kind](op, variables);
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

  /** Runs a mutation whose result is the payload at `data[field]`; an error payload becomes a ProviderError. */
  async function mutate(
    op: string,
    field: string,
    variables: Record<string, unknown>,
  ): Promise<void> {
    await acquireWrite();
    const error = await run(op, variables, (data) => mutationError(data, field, op), "mutate");
    if (error !== null)
      throw new ProviderError("spotify-web", errorKindOf(error), `Spotify ${op}: ${error}`);
  }

  /** POSTs to the spclient playlist service; shape mismatches in `map` become `parse` errors. */
  async function playlistApi<T>(path: string, body: unknown, map: (res: unknown) => T): Promise<T> {
    await acquireWrite();
    const res = await gql.playlistApi(path, body);
    try {
      return map(res);
    } catch (e) {
      if (e instanceof SpotifyShapeError)
        throw new ProviderError("spotify-web", "parse", `Spotify playlist${path}: ${e.message}`, {
          cause: e,
        });
      throw e;
    }
  }

  /** Row uids of every row in playlist `id` holding one of `trackIds`, read page by page. */
  async function rowsOf(id: string, trackIds: Set<string>): Promise<string[]> {
    const uids: string[] = [];
    let cursor: string | undefined;
    do {
      const offset = offsetOf(cursor);
      const page = await run("fetchPlaylist", playlistVars(id, offset, PAGE_SIZE), (data) =>
        mapPlaylistItems(data, offset, skip),
      );
      if (!page)
        throw new ProviderError("spotify-web", "unavailable", `Spotify playlist ${id} not found`);
      for (const e of page.items) if (e.itemId && trackIds.has(e.track.id)) uids.push(e.itemId);
      cursor = page.next ?? undefined;
    } while (cursor !== undefined);
    return uids;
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
      return run("getTrack", { uri: trackUri(id) }, (data) => mapTrackUnion(data, skip));
    },

    async setLiked(ids, liked) {
      // Both mutations are idempotent: saving a saved track or removing an unsaved one succeeds.
      for (const batch of chunks([...new Set(ids)], WRITE_BATCH)) {
        const libraryItemUris = batch.map(trackUri);
        if (liked)
          await mutate("addToLibrary", "addLibraryItems", { libraryItemUris, interactionId: null });
        else await mutate("removeFromLibrary", "removeLibraryItems", { libraryItemUris });
      }
    },

    async playlistAdd(playlistId, ids) {
      // Each batch goes to the bottom after the previous one, so the order holds.
      for (const batch of chunks(ids, WRITE_BATCH))
        await mutate("addToPlaylist", "addItemsToPlaylist", {
          playlistUri: playlistUri(playlistId),
          playlistItemUris: batch.map(trackUri),
          newPosition: { moveType: "BOTTOM_OF_PLAYLIST", fromUid: null },
          interactionId: null,
        });
    },

    async playlistRemove(playlistId, items) {
      const uids = new Set<string>();
      const everyRow = new Set<string>();
      for (const it of items) {
        if (it.itemId) uids.add(it.itemId);
        else everyRow.add(it.id);
      }
      if (everyRow.size > 0) for (const uid of await rowsOf(playlistId, everyRow)) uids.add(uid);
      // Uids that are already gone are ignored by Spotify.
      for (const batch of chunks([...uids], WRITE_BATCH))
        await mutate("removeFromPlaylist", "removeItemsFromPlaylist", {
          playlistUri: playlistUri(playlistId),
          uids: batch,
        });
    },

    async createPlaylist(name, createOpts) {
      const user = await username();
      if (!user)
        throw new ProviderError("spotify-web", "forbidden", "an anonymous session has no library");
      // What the web player does: create the list with its attributes, then add it to the top of the rootlist
      // (the library), unpublished.
      const values: Record<string, string> = { name };
      if (createOpts?.description) values.description = createOpts.description;
      const id = await playlistApi(
        "/playlist",
        {
          ops: [
            {
              kind: "UPDATE_LIST_ATTRIBUTES",
              updateListAttributes: { newAttributes: { values } },
            },
          ],
          info: { source: { client: "WEBPLAYER" } },
        },
        mapCreatedPlaylist,
      );
      await playlistApi(
        `/user/${encodeURIComponent(user)}/rootlist/changes`,
        {
          deltas: [
            {
              ops: [
                {
                  kind: "ADD",
                  add: {
                    addFirst: true,
                    items: [
                      {
                        uri: playlistUri(id),
                        attributes: { timestamp: String(clock.now()), public: false },
                      },
                    ],
                  },
                },
              ],
              info: { source: { client: "WEBPLAYER" } },
            },
          ],
          wantResultingRevisions: false,
          wantSyncResult: false,
          nonces: [],
        },
        () => undefined,
      );
      return id;
    },

    async searchTracks(q, limit) {
      // Spotify's search understands field filters, `isrc:<ISRC>` included, so the query goes through as is.
      if (!q.trim() || limit <= 0) return [];
      const tracks = await run(
        "searchTracks",
        {
          searchTerm: q,
          offset: 0,
          limit: Math.min(limit, SEARCH_LIMIT),
          numberOfTopResults: 20,
          includeAudiobooks: false,
          includePreReleases: false,
          includeAlbumPreReleases: false,
          includeAuthors: false,
        },
        (data) => mapSearchTracks(data, skip),
      );
      return tracks.slice(0, limit);
    },
  };
}
