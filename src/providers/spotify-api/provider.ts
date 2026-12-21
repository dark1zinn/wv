/** `spotify-api` account provider: the official Web API, Personal tier (PLAN §6.4). */
import type { Logger } from "../../core/log.ts";
import { nullLogger } from "../../core/log.ts";
import { errorText, type FetchLike } from "../../core/net/http.ts";
import type { Clock, RateLimit } from "../../core/net/ratelimit.ts";
import { ProviderError } from "../errors.ts";
import type { AccountInfo, AccountProvider, ProviderTrack } from "../types.ts";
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

export interface SpotifyApiProviderOptions {
  tokens: SpotifyApiTokens;
  /** Receives refreshed tokens for persisting. */
  onTokens: (t: SpotifyApiTokens) => void | Promise<void>;
  fetch?: FetchLike;
  log?: Logger;
  clock?: Clock;
  rateLimit?: RateLimit;
}

export type SpotifyApiProvider = AccountProvider & {
  /** A catalog track by base-62 id, or null when Spotify doesn't know it. */
  track(id: string): Promise<ProviderTrack | null>;
  /** The current token set (after any refresh). */
  tokens(): SpotifyApiTokens;
};

/** Metadata-only fields for `GET /playlists/{id}` (snapshot checks shouldn't download the first item page). */
const PLAYLIST_FIELDS =
  "id,name,description,collaborative,snapshot_id,images,owner(id,display_name),items.total";
const SPOTIFY_ID_RE = /^[0-9A-Za-z]{22}$/;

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

    track: (id) =>
      parsed("tracks", async () => {
        if (!SPOTIFY_ID_RE.test(id)) return null;
        // 400 = "invalid id" for ids Spotify can't decode.
        const raw = await orNull(client.get(`tracks/${id}`), 400);
        return raw === null ? null : mapTrack(raw, skip);
      }),

    tokens: client.tokens,
  };
}
