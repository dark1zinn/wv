/** `spotify-api` account provider: the official Web API, Personal tier (PLAN §6.4). */
import * as v from "valibot";
import type { Logger } from "../../core/log.ts";
import { nullLogger } from "../../core/log.ts";
import { errorText, type FetchLike } from "../../core/net/http.ts";
import type { Clock, RateLimit } from "../../core/net/ratelimit.ts";
import { ProviderError } from "../errors.ts";
import type { AccountInfo, AccountProvider, ProviderTrack } from "../types.ts";
import type { SpotifyPlayerApi } from "../../daemon/engine/spotify.ts";
import { createSpotifyApiClient } from "./client.ts";
import {
  mapPage,
  mapPlaylist,
  mapPlaylistEntry,
  mapSavedTrack,
  mapTrack,
  mapUser,
  type SkipFn,
} from "./map.ts";
import type { SpotifyApiTokens } from "./pkce.ts";
import { createSpotifyPlayer } from "./player.ts";

export interface SpotifyApiProviderOptions {
  tokens: SpotifyApiTokens;
  /** Receives refreshed tokens for persisting. */
  onTokens: (t: SpotifyApiTokens) => void | Promise<void>;
  fetch?: FetchLike;
  log?: Logger;
  clock?: Clock;
  rateLimit?: RateLimit;
  writeRateLimit?: RateLimit;
  playerRateLimit?: RateLimit;
}

export type SpotifyApiProvider = AccountProvider & {
  /** A catalog track by base-62 id, or null when Spotify doesn't know it. */
  track(id: string): Promise<ProviderTrack | null>;
  /** The current token set (after any refresh). */
  tokens(): SpotifyApiTokens;
  /** Remote control of the account's Spotify devices, sharing this login. */
  player: SpotifyPlayerApi;
};

/** Metadata-only fields for `GET /playlists/{id}` (snapshot checks shouldn't download the first item page). */
const PLAYLIST_FIELDS =
  "id,name,description,collaborative,snapshot_id,images,owner(id,display_name),items.total";
const SPOTIFY_ID_RE = /^[0-9A-Za-z]{22}$/;
/** `PUT`/`DELETE /me/library` take at most 40 URIs per request. */
const LIBRARY_BATCH = 40;
/** `POST`/`DELETE /playlists/{id}/items` take at most 100 items per request. */
const PLAYLIST_BATCH = 100;
/** Personal tier: `/search` returns at most 10 results per type and page (Feb 2026). */
const SEARCH_PAGE = 10;

const CreatedPlaylistSchema = v.object({ id: v.string() });
const SearchResponseSchema = v.object({ tracks: v.unknown() });

const trackUri = (id: string): string => `spotify:track:${id}`;

function chunks<T>(xs: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

export function createSpotifyApiProvider(opts: SpotifyApiProviderOptions): SpotifyApiProvider {
  const log = opts.log ?? nullLogger;
  const client = createSpotifyApiClient(opts);
  const skip: SkipFn = (reason, item) =>
    log.debug("spotify-api: skipped item", { reason, ...item });

  /** Last `/me` answer; playlist `writable` needs the account's user id. */
  let me: Promise<AccountInfo> | undefined;
  const fetchMe = (): Promise<AccountInfo> => {
    const p = (async () => mapUser(await client.get("me")))();
    me = p;
    p.catch(() => {
      if (me === p) me = undefined;
    });
    return p;
  };
  const myId = async (): Promise<string | undefined> => (await (me ?? fetchMe())).id;

  /** Runs a mapping step, turning shape errors into `parse` ProviderErrors. */
  async function parsed<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError(
        "spotify-api",
        "parse",
        `Spotify ${op}: unexpected response (${errorText(e)})`,
        {
          cause: e,
        },
      );
    }
  }

  /** Null on 404 (and on `badStatus`), rethrows everything else. */
  async function orNull<T>(p: Promise<T>, badStatus?: number): Promise<T | null> {
    try {
      return await p;
    } catch (e) {
      if (e instanceof ProviderError && (e.status === 404 || e.status === badStatus)) return null;
      throw e;
    }
  }

  return {
    id: "spotify-api",
    service: "spotify",

    account: () => parsed("me", fetchMe),

    myPlaylists: (cursor) =>
      parsed("me/playlists", async () => {
        const meId = await myId();
        const raw = await client.get(cursor ?? "me/playlists", cursor ? undefined : { limit: 50 });
        return mapPage(raw, (it) => {
          const p = mapPlaylist(it, meId);
          if (!p) skip("unparseable playlist", {});
          return p;
        });
      }),

    playlist: (id) =>
      parsed("playlists", async () => {
        const raw = await orNull(
          client.get(`playlists/${encodeURIComponent(id)}`, { fields: PLAYLIST_FIELDS }),
        );
        if (raw === null) return null;
        const p = mapPlaylist(raw, await myId());
        if (!p) throw new Error("playlist object has an unexpected shape");
        return p;
      }),

    playlistItems: (id, cursor) =>
      parsed("playlists/items", async () => {
        const raw = await client.get(
          cursor ?? `playlists/${encodeURIComponent(id)}/items`,
          cursor ? undefined : { limit: 100, additional_types: "track,episode" },
        );
        return mapPage(raw, (it) => mapPlaylistEntry(it, skip));
      }),

    likedTracks: (cursor) =>
      parsed("me/tracks", async () => {
        const raw = await client.get(cursor ?? "me/tracks", cursor ? undefined : { limit: 50 });
        return mapPage(raw, (it) => mapSavedTrack(it, skip));
      }),

    setLiked: (ids, liked) =>
      parsed("me/library", async () => {
        // Since Feb 2026 the library is saved/removed by URI; both are idempotent.
        for (const batch of chunks(ids, LIBRARY_BATCH)) {
          await client.request(liked ? "PUT" : "DELETE", "me/library", {
            query: { uris: batch.map(trackUri).join(",") },
          });
        }
      }),

    playlistAdd: (playlistId, ids) =>
      parsed("playlists/items", async () => {
        // No `position`: appended in order, one batch after the other.
        for (const batch of chunks(ids, PLAYLIST_BATCH)) {
          await client.request("POST", `playlists/${encodeURIComponent(playlistId)}/items`, {
            body: { uris: batch.map(trackUri) },
          });
        }
      }),

    playlistRemove: (playlistId, items) =>
      parsed("playlists/items", async () => {
        // The Web API removes by URI only (every occurrence), so `itemId` can't narrow it to one row.
        const uris = [...new Set(items.map((it) => trackUri(it.id)))];
        for (const batch of chunks(uris, PLAYLIST_BATCH)) {
          await client.request("DELETE", `playlists/${encodeURIComponent(playlistId)}/items`, {
            body: { items: batch.map((uri) => ({ uri })) },
          });
        }
      }),

    createPlaylist: (name, createOpts) =>
      parsed("me/playlists", async () => {
        const raw = await client.request("POST", "me/playlists", {
          body: {
            name,
            public: false,
            ...(createOpts?.description !== undefined && { description: createOpts.description }),
          },
        });
        return v.parse(CreatedPlaylistSchema, raw).id;
      }),

    searchTracks: (q, limit) =>
      parsed("search", async () => {
        const out: ProviderTrack[] = [];
        if (limit <= 0) return out;
        // `isrc:<ISRC>` is Spotify's own field filter and passes through as is.
        let next: string | null = null;
        do {
          const raw = await client.get(
            next ?? "search",
            next ? undefined : { q, type: "track", limit: Math.min(limit, SEARCH_PAGE) },
          );
          const page = mapPage(v.parse(SearchResponseSchema, raw).tracks, (it) =>
            mapTrack(it, skip),
          );
          out.push(...page.items);
          next = page.next;
        } while (next !== null && out.length < limit);
        return out.slice(0, limit);
      }),

    track: (id) =>
      parsed("tracks", async () => {
        if (!SPOTIFY_ID_RE.test(id)) return null;
        // 400 = "invalid id" for ids Spotify can't decode.
        const raw = await orNull(client.get(`tracks/${id}`), 400);
        return raw === null ? null : mapTrack(raw, skip);
      }),

    tokens: client.tokens,
    player: createSpotifyPlayer(client),
  };
}
