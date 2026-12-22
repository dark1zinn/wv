/**
 * YouTube Music metadata client (PLAN §6.5) over youtubei.js InnerTube calls: anonymous, or logged in from browser
 * cookies (InnerTube signs each request with a SAPISIDHASH), which adds the account's library. Not used for stream
 * URLs (yt-dlp resolves those). One lazily created session per client; every HTTP request goes through a ≤ 2 req/s
 * limiter.
 */
import type * as YtLib from "youtubei.js";
import * as v from "valibot";
import type { ApiResponse, Innertube } from "youtubei.js";
import type { Logger } from "../../core/log.ts";
import { nullLogger } from "../../core/log.ts";
import { errorText, type FetchLike, parseRetryAfter } from "../../core/net/http.ts";
import {
  type Clock,
  createRateLimiter,
  type RateLimit,
  realClock,
} from "../../core/net/ratelimit.ts";
import { type Cookie, cookieHeader } from "../../tools/cookies.ts";
import { ProviderError } from "../errors.ts";
import type {
  AccountInfo,
  AlbumDetail,
  ArtistDetail,
  LikedEntry,
  Page,
  PlaylistEntry,
  PlaylistRemoval,
  ProviderAlbum,
  ProviderArtist,
  ProviderPlaylist,
  ProviderTrack,
  SearchKind,
  SearchResults,
} from "../types.ts";
import {
  albumPlaylistId,
  isSignedOut,
  LIKED_PLAYLIST_ID,
  type ListItemFactory,
  mapAccountMenu,
  mapAlbumItem,
  mapAlbumPage,
  mapArtistItem,
  mapArtistPage,
  mapLibraryPage,
  mapListTrack,
  mapPanelVideo,
  mapPlaylistHeader,
  mapPlaylistRows,
  mapPlaylistTracks,
  searchShelfItems,
  type SkipFn,
  withAudioIds,
} from "./map.ts";

export interface YtMusicClient {
  /** Parallel filtered searches for the requested kinds; each list in YTM relevance order, ≤ limit items. */
  search(q: string, opts: { kinds: SearchKind[]; limit: number }): Promise<SearchResults>;
  /** One filtered search, used for matcher candidates (PLAN §10: songs top 5, videos top 3). */
  searchTracks(q: string, filter: "song" | "video", limit: number): Promise<ProviderTrack[]>;
  track(videoId: string): Promise<ProviderTrack | null>;
  /**
   * The radio ("automix" up-next queue) YTM builds for a video, in play order, ≤ limit tracks; the seed itself and
   * repeats are left out. Works anonymously.
   */
  radio(videoId: string, limit: number): Promise<ProviderTrack[]>;
  album(browseId: string): Promise<AlbumDetail | null>;
  artist(channelId: string): Promise<ArtistDetail | null>;
  /** The logged-in account. Throws `auth` when the client has no cookies or InnerTube answers signed out. */
  account(): Promise<AccountInfo>;
  /** Playlists in the account's library (owned and saved; Liked Music excluded), in library order. */
  libraryPlaylists(cursor?: string): Promise<Page<ProviderPlaylist>>;
  /** Playlist metadata (id without `VL`), or null when YTM has no such playlist. */
  playlist(id: string): Promise<ProviderPlaylist | null>;
  /** A playlist's rows in playlist order; `itemId` is the row's `setVideoId`. */
  playlistItems(id: string, cursor?: string): Promise<Page<PlaylistEntry>>;
  /** Liked Music (playlist `LM`), most recently liked first; YTM has no like timestamps. */
  likedTracks(cursor?: string): Promise<Page<LikedEntry>>;
  /** Likes or unlikes videos, one request each; liking a liked video is a no-op on YTM's side. */
  setLiked(videoIds: string[], liked: boolean): Promise<void>;
  /** Appends videos to the end of an owned playlist, in order; duplicates are added too. */
  playlistAdd(playlistId: string, videoIds: string[]): Promise<void>;
  /**
   * Removes playlist rows by `setVideoId` (`itemId`); items without one remove every row of that video, found by
   * reading the playlist. Rows already gone are skipped.
   */
  playlistRemove(playlistId: string, items: PlaylistRemoval[]): Promise<void>;
  /** Creates an empty PRIVATE playlist in the library and returns its id (without `VL`). */
  createPlaylist(name: string, opts?: { description?: string }): Promise<string>;
  /**
   * The video's plain (unsynced) lyrics from its Lyrics tab, or null when YTM shows none. Works anonymously. Only
   * failures to reach or read YTM throw.
   */
  lyrics(videoId: string): Promise<string | null>;
}

/** PLAN §6.5: ≤ 2 req/s InnerTube. */
export const DEFAULT_RATE_LIMIT: RateLimit = { requests: 2, windowMs: 1000, jitterMs: 150 };

export interface YtMusicClientOptions {
  log?: Logger;
  /** HTTP transport; tests pass one that serves recorded responses. */
  fetch?: FetchLike;
  rateLimit?: RateLimit;
  clock?: Clock;
  /** youtube.com browser cookies; without them the session is anonymous and library calls fail with `auth`. */
  cookies?: Cookie[];
}

/** Library paging cursors live this long; a later page request must restart from the first page. */
const CURSOR_TTL_MS = 10 * 60_000;
const MAX_CURSORS = 256;

interface CursorEntry {
  /** What the cursor pages through (`library`, `liked`, `playlist:<id>`). */
  scope: string;
  token: string;
  expiresAt: number;
}

/**
 * InnerTube continuation tokens, kept here and handed out as short random keys (`Page.next`), so callers never hold
 * the long tokens and a stale one fails clearly. Bounded; oldest entries go first.
 */
function createCursorStore(clock: Clock) {
  const entries = new Map<string, CursorEntry>();
  return {
    put(scope: string, token: string): string {
      const now = clock.now();
      for (const [key, e] of entries) if (e.expiresAt <= now) entries.delete(key);
      for (const key of entries.keys()) {
        if (entries.size < MAX_CURSORS) break;
        entries.delete(key);
      }
      const key = crypto.randomUUID();
      entries.set(key, { scope, token, expiresAt: now + CURSOR_TTL_MS });
      return key;
    },
    get(scope: string, key: string): string {
      const e = entries.get(key);
      if (!e || e.scope !== scope || e.expiresAt <= clock.now()) {
        throw new ProviderError(
          "ytmusic",
          "unavailable",
          "YouTube Music page cursor is unknown or expired; start again from the first page",
        );
      }
      return e.token;
    },
  };
}

/** Puts the cookie InnerTube signs with first: youtubei.js finds it with an unanchored `SAPISID=` match. */
function sessionCookie(cookies: Cookie[]): string {
  const sorted = [...cookies].sort(
    (a, b) => Number(b.name === "SAPISID") - Number(a.name === "SAPISID"),
  );
  return cookieHeader(sorted, "https://www.youtube.com/");
}

function signedOut(): ProviderError {
  return new ProviderError(
    "ytmusic",
    "auth",
    "YouTube Music answered signed out: the stored login is no longer valid",
  );
}

/** Non-2xx, non-429 InnerTube status; classified by `run`. */
class HttpStatusError extends Error {
  override readonly name = "HttpStatusError";
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Statuses that mean InnerTube rejected the session (visitor data/context), not the request. */
const SESSION_REJECTED: Record<number, true> = { 400: true, 401: true, 403: true };
const VIDEO_ID_RE = /^[\w-]{11}$/;

/** Playlist edits per `browse/edit_playlist` request; keeps each write small. */
const EDIT_BATCH = 50;

const EditResult = v.object({ status: v.optional(v.string()) });
const CreateResult = v.object({ playlistId: v.string() });

function nullOn404(e: unknown): null {
  if (e instanceof HttpStatusError && e.status === 404) return null;
  throw e;
}

const BrowseConfig = v.object({
  browseEndpointContextSupportedConfigs: v.object({
    browseEndpointContextMusicConfig: v.object({ pageType: v.string() }),
  }),
});

/** `pageType` of a browse endpoint's payload (what a tab opens), undefined for anything else. */
function browsePageType(payload: unknown): string | undefined {
  const r = v.safeParse(BrowseConfig, payload);
  return r.success
    ? r.output.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig.pageType
    : undefined;
}

/** Playlist ids are stored without the browse prefix. */
function stripVL(id: string): string {
  return id.startsWith("VL") ? id.slice(2) : id;
}

interface Session {
  lib: typeof YtLib;
  yt: Innertube;
}

export function createYtMusicClient(opts: YtMusicClientOptions = {}): YtMusicClient {
  const log = opts.log ?? nullLogger;
  const clock = opts.clock ?? realClock;
  const transport = opts.fetch ?? fetch;
  const acquire = createRateLimiter(opts.rateLimit ?? DEFAULT_RATE_LIMIT, clock);
  const skip: SkipFn = (reason, item) => log.debug("ytm: skipped item", { reason, ...item });
  const cookie = opts.cookies && opts.cookies.length > 0 ? sessionCookie(opts.cookies) : undefined;
  const cursors = createCursorStore(clock);

  const limitedFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    await acquire();
    let res: Response;
    try {
      res = await transport(input, init);
    } catch (e) {
      throw new ProviderError(
        "ytmusic",
        "network",
        `YouTube Music request failed: ${errorText(e)}`,
        {
          cause: e,
        },
      );
    }
    if (res.ok) return res;
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
      throw new ProviderError("ytmusic", "rate-limited", "YouTube Music rate limit (HTTP 429)", {
        retryAfterMs,
        status: 429,
      });
    }
    throw new HttpStatusError(res.status);
  };

  let session: Promise<Session> | undefined;
  const getSession = (): Promise<Session> => {
    if (session) return session;
    const created = (async () => {
      // Loaded on first use: importing youtubei.js costs ~280 ms, which commands that never touch YTM shouldn't pay.
      const lib = await import("youtubei.js");
      // youtubei.js logs to the console by default; route parser complaints to our logger instead.
      lib.Log.setLevel(lib.Log.Level.NONE);
      lib.Parser.setParserErrorHandler((e) =>
        log.debug("ytm: parser", { classname: e.classname, error_type: e.error_type }),
      );
      const yt = await lib.Innertube.create({
        retrieve_player: false,
        generate_session_locally: true,
        retrieve_innertube_config: false,
        enable_session_cache: false,
        lang: "en",
        location: "US",
        fetch: limitedFetch as typeof fetch,
        ...(cookie ? { cookie } : {}),
      });
      return { lib, yt };
    })();
    session = created;
    created.catch(() => {
      if (session === created) session = undefined;
    });
    return created;
  };

  /** Runs one operation; recreates a rejected session once, then maps every failure to a ProviderError. */
  async function run<T>(op: string, fn: (s: Session) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let current: Promise<Session> | undefined;
      try {
        current = getSession();
        return await fn(await current);
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        if (e instanceof HttpStatusError) {
          if (attempt === 0 && SESSION_REJECTED[e.status]) {
            log.warn("ytm: session rejected, recreating", { op, status: e.status });
            if (session === current) session = undefined;
            continue;
          }
          if (cookie && e.status === 401) {
            throw new ProviderError(
              "ytmusic",
              "auth",
              `YouTube Music ${op}: login rejected (HTTP 401)`,
              {
                cause: e,
                status: 401,
              },
            );
          }
          throw new ProviderError(
            "ytmusic",
            "unavailable",
            `YouTube Music ${op}: HTTP ${e.status}`,
            {
              cause: e,
              status: e.status,
            },
          );
        }
        throw new ProviderError("ytmusic", "parse", `YouTube Music ${op}: ${errorText(e)}`, {
          cause: e,
        });
      }
    }
  }

  /** Browse response for an id, or null when YTM has nothing under it. */
  async function browse(s: Session, browseId: string): Promise<ApiResponse | null> {
    let res: ApiResponse;
    try {
      res = await s.yt.actions.execute("/browse", { browseId, client: "YTMUSIC" });
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 404) return null;
      throw e;
    }
    return res.data.contents ? res : null;
  }

  async function filteredSearch(
    s: Session,
    q: string,
    type: "song" | "video" | "album" | "artist",
  ) {
    return searchShelfItems(await s.yt.music.search(q, { type }));
  }

  function requireLogin(): void {
    if (!cookie) throw new ProviderError("ytmusic", "auth", "not logged in to YouTube Music");
  }

  /** A library browse (first page by id or a continuation); signed-out answers mean the login is dead. */
  async function libraryBrowse(
    s: Session,
    body: { browseId: string } | { continuation: string },
  ): Promise<unknown> {
    let res: ApiResponse;
    try {
      res = await s.yt.actions.execute("/browse", { ...body, client: "YTMUSIC" });
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 404) return null;
      throw e;
    }
    if (isSignedOut(res.data)) throw signedOut();
    return res.data;
  }

  const listItem =
    (s: Session): ListItemFactory =>
    (raw) =>
      new s.lib.YTNodes.MusicResponsiveListItem(raw);

  /** One page of a playlist's rows; the first page also reports the playlist's track count. */
  async function playlistPage(
    op: string,
    id: string,
    scope: string,
    cursor: string | undefined,
  ): Promise<Page<PlaylistEntry>> {
    requireLogin();
    const token = cursor === undefined ? undefined : cursors.get(scope, cursor);
    return run(op, async (s) => {
      const data = await libraryBrowse(
        s,
        token ? { continuation: token } : { browseId: `VL${id}` },
      );
      if (data === null) {
        throw new ProviderError("ytmusic", "unavailable", `YouTube Music has no playlist ${id}`, {
          status: 404,
        });
      }
      const rows = mapPlaylistRows(data, listItem(s), skip);
      const page: Page<PlaylistEntry> = {
        items: rows.entries,
        next: rows.token ? cursors.put(scope, rows.token) : null,
      };
      const total = token ? undefined : mapPlaylistHeader(id, data)?.trackCount;
      if (total !== undefined) page.total = total;
      return page;
    });
  }

  /** A logged-in write; signed-out answers mean the login is dead, 403 that the account may not do it. */
  async function write(s: Session, op: string, endpoint: string, body: object): Promise<unknown> {
    let res: ApiResponse;
    try {
      res = await s.yt.actions.execute(endpoint, { ...body, client: "YTMUSIC" });
    } catch (e) {
      if (e instanceof HttpStatusError && e.status === 403) {
        throw new ProviderError(
          "ytmusic",
          "forbidden",
          `YouTube Music ${op}: not allowed for this account (HTTP 403)`,
          { cause: e, status: 403 },
        );
      }
      throw e;
    }
    if (isSignedOut(res.data)) throw signedOut();
    return res.data;
  }

  /** One `browse/edit_playlist` call per batch of actions; YTM answers `STATUS_SUCCEEDED` when it applied them. */
  async function editPlaylist(
    op: string,
    playlistId: string,
    actions: Record<string, string>[],
  ): Promise<void> {
    for (let i = 0; i < actions.length; i += EDIT_BATCH) {
      const batch = actions.slice(i, i + EDIT_BATCH);
      await run(op, async (s) => {
        const data = await write(s, op, "/browse/edit_playlist", { playlistId, actions: batch });
        const status = v.parse(EditResult, data).status;
        if (status !== "STATUS_SUCCEEDED") {
          throw new ProviderError(
            "ytmusic",
            "unavailable",
            `YouTube Music ${op}: playlist ${playlistId} edit failed (${status ?? "no status"})`,
          );
        }
      });
    }
  }

  /** Every row of a playlist, all pages. */
  async function allRows(op: string, playlistId: string): Promise<PlaylistEntry[]> {
    const rows: PlaylistEntry[] = [];
    let token: string | null = null;
    do {
      const body: { browseId: string } | { continuation: string } = token
        ? { continuation: token }
        : { browseId: `VL${playlistId}` };
      token = await run(op, async (s) => {
        const data = await libraryBrowse(s, body);
        if (data === null) {
          throw new ProviderError(
            "ytmusic",
            "unavailable",
            `YouTube Music has no playlist ${playlistId}`,
            { status: 404 },
          );
        }
        const page = mapPlaylistRows(data, listItem(s), skip);
        rows.push(...page.entries);
        return page.token;
      });
    } while (token);
    return rows;
  }

  function take<I, O>(items: I[], limit: number, map: (item: I) => O | null): O[] {
    const out: O[] = [];
    for (const item of items) {
      if (out.length >= limit) break;
      const mapped = map(item);
      if (mapped) out.push(mapped);
    }
    return out;
  }

  const client: YtMusicClient = {
    async searchTracks(q, filter, limit) {
      if (!q.trim() || limit <= 0) return [];
      return run(`search ${filter}s`, async (s) =>
        take(await filteredSearch(s, q, filter), limit, (item) => mapListTrack(item, {}, skip)),
      );
    },

    async search(q, { kinds, limit }) {
      const none = Promise.resolve([]);
      const [tracks, albums, artists] = await Promise.all([
        kinds.includes("track") ? client.searchTracks(q, "song", limit) : none,
        kinds.includes("album") && q.trim() && limit > 0
          ? run("search albums", async (s): Promise<ProviderAlbum[]> =>
              take(await filteredSearch(s, q, "album"), limit, (item) => mapAlbumItem(item, skip)),
            )
          : none,
        kinds.includes("artist") && q.trim() && limit > 0
          ? run("search artists", async (s): Promise<ProviderArtist[]> =>
              take(await filteredSearch(s, q, "artist"), limit, (item) =>
                mapArtistItem(item, skip),
              ),
            )
          : none,
      ]);
      return { tracks, albums, artists };
    },

    async track(videoId) {
      if (!VIDEO_ID_RE.test(videoId)) return null;
      return run("track", async (s) => {
        const endpoint = new s.lib.YTNodes.NavigationEndpoint({ watchNextEndpoint: { videoId } });
        const res = await endpoint
          .call(s.yt.actions, { client: "YTMUSIC", parse: true })
          .catch((e: unknown) => {
            if (e instanceof HttpStatusError && e.status === 404) return null;
            throw e;
          });
        if (!res) return null;
        const videos = res.contents_memo?.getType(s.lib.YTNodes.PlaylistPanelVideo) ?? [];
        const current = videos.find((v) => v.video_id === videoId);
        return current ? mapPanelVideo(current) : null;
      });
    },

    async lyrics(videoId) {
      if (!VIDEO_ID_RE.test(videoId)) return null;
      return run("lyrics", async (s) => {
        const next = new s.lib.YTNodes.NavigationEndpoint({ watchNextEndpoint: { videoId } });
        const res = await next
          .call(s.yt.actions, { client: "YTMUSIC", parse: true })
          .catch(nullOn404);
        // The Lyrics tab opens a browse page; videos without lyrics have no such tab, or one without that endpoint.
        const tab = res?.contents_memo
          ?.getType(s.lib.YTNodes.Tab)
          .find((t) => browsePageType(t.endpoint?.payload) === "MUSIC_PAGE_TYPE_TRACK_LYRICS");
        if (!tab) return null;
        const page = await tab.endpoint
          .call(s.yt.actions, { client: "YTMUSIC", parse: true })
          .catch(nullOn404);
        // A "lyrics not available" page holds a Message instead of the description shelf.
        const shelf = page?.contents_memo?.getType(s.lib.YTNodes.MusicDescriptionShelf)[0];
        const text = shelf?.description.toString().trim();
        return text ? text : null;
      });
    },

    async radio(videoId, limit) {
      if (!VIDEO_ID_RE.test(videoId) || limit <= 0) return [];
      return run("radio", async (s) => {
        // `next` for a bare video id only previews the automix; getUpNext follows it to the radio playlist (RDAMVM…).
        const panel = await s.yt.music.getUpNext(videoId, true);
        const seen = new Set([videoId]);
        const out: ProviderTrack[] = [];
        for (const node of panel.contents) {
          const video = node.is(s.lib.YTNodes.PlaylistPanelVideo)
            ? node
            : node.is(s.lib.YTNodes.PlaylistPanelVideoWrapper)
              ? node.primary
              : null;
          if (!video || seen.has(video.video_id)) continue;
          seen.add(video.video_id);
          const track = mapPanelVideo(video);
          if (!track) {
            skip("radio item without title, artist or duration", { id: video.video_id });
            continue;
          }
          out.push(track);
          if (out.length >= limit) break;
        }
        return out;
      });
    },

    async album(browseId) {
      if (!browseId.startsWith("MPR")) return null;
      return run("album", async (s) => {
        const res = await browse(s, browseId);
        if (!res) return null;
        const page = new s.lib.YTMusic.Album(res);
        const detail = mapAlbumPage(browseId, page, skip);
        const playlistId = albumPlaylistId(page);
        if (!playlistId || detail.tracks.every((t) => t.kind === "song")) return detail;
        const playlist = await s.yt.music.getPlaylist(playlistId);
        return withAudioIds(detail, mapPlaylistTracks(playlist, { artists: detail.artists }, skip));
      });
    },

    async artist(channelId) {
      if (!channelId.startsWith("UC")) return null;
      return run("artist", async (s) => {
        const res = await browse(s, channelId);
        if (!res) return null;
        const page = mapArtistPage(channelId, new s.lib.YTMusic.Artist(res, s.yt.actions));
        let topTracks = page.shelfTracks;
        if (page.topSongsBrowseId) {
          // The shelf rows carry no durations; its playlist has complete rows in the same order.
          const playlist = await s.yt.music.getPlaylist(page.topSongsBrowseId);
          const full = mapPlaylistTracks(
            playlist,
            { artists: [{ id: channelId, name: page.artist.name }] },
            skip,
          );
          if (full.length > 0) topTracks = full;
        }
        return { ...page.artist, topTracks };
      });
    },

    async account() {
      requireLogin();
      return run("account", async (s) => {
        const res = await s.yt.actions.execute("/account/account_menu", { client: "YTMUSIC" });
        if (isSignedOut(res.data)) throw signedOut();
        const info = mapAccountMenu(res.data);
        if (!info) throw signedOut();
        return info;
      });
    },

    async libraryPlaylists(cursor) {
      requireLogin();
      const token = cursor === undefined ? undefined : cursors.get("library", cursor);
      return run("library playlists", async (s) => {
        const data = await libraryBrowse(
          s,
          token ? { continuation: token } : { browseId: "FEmusic_liked_playlists" },
        );
        if (data === null)
          throw new ProviderError("ytmusic", "unavailable", "YouTube Music library not found");
        const page = mapLibraryPage(data, skip);
        return {
          items: page.playlists,
          next: page.token ? cursors.put("library", page.token) : null,
        };
      });
    },

    async playlist(id) {
      requireLogin();
      const pid = stripVL(id);
      return run("playlist", async (s) => {
        const data = await libraryBrowse(s, { browseId: `VL${pid}` });
        return data === null ? null : mapPlaylistHeader(pid, data);
      });
    },

    playlistItems(id, cursor) {
      const pid = stripVL(id);
      return playlistPage("playlist items", pid, `playlist:${pid}`, cursor);
    },

    async likedTracks(cursor) {
      const page = await playlistPage("liked tracks", LIKED_PLAYLIST_ID, "liked", cursor);
      const liked: Page<LikedEntry> = {
        items: page.items.map((e) => ({ track: e.track })),
        next: page.next,
      };
      if (page.total !== undefined) liked.total = page.total;
      return liked;
    },

    async setLiked(videoIds, liked) {
      requireLogin();
      const endpoint = liked ? "/like/like" : "/like/removelike";
      const op = liked ? "like" : "unlike";
      for (const videoId of videoIds) {
        await run(op, (s) => write(s, op, endpoint, { target: { videoId } }));
      }
    },

    async playlistAdd(playlistId, videoIds) {
      requireLogin();
      if (videoIds.length === 0) return;
      // DEDUPE_OPTION_SKIP: add videos already in the playlist instead of failing the whole batch.
      await editPlaylist(
        "playlist add",
        stripVL(playlistId),
        videoIds.map((addedVideoId) => ({
          action: "ACTION_ADD_VIDEO",
          addedVideoId,
          dedupeOption: "DEDUPE_OPTION_SKIP",
        })),
      );
    },

    async playlistRemove(playlistId, items) {
      requireLogin();
      if (items.length === 0) return;
      const pid = stripVL(playlistId);
      const byRow = new Map<string, string>();
      const wholeTracks = new Set<string>();
      for (const item of items) {
        if (item.itemId) byRow.set(item.itemId, item.id);
        else wholeTracks.add(item.id);
      }
      // Without row ids, and to skip rows that are already gone (YTM fails the whole batch on those), read the rows.
      const rows = await allRows("playlist remove", pid);
      const actions: Record<string, string>[] = [];
      for (const row of rows) {
        if (!row.itemId) continue;
        if (byRow.has(row.itemId) || wholeTracks.has(row.track.id)) {
          actions.push({
            action: "ACTION_REMOVE_VIDEO",
            setVideoId: row.itemId,
            removedVideoId: row.track.id,
          });
        }
      }
      if (actions.length > 0) await editPlaylist("playlist remove", pid, actions);
    },

    async createPlaylist(name, opts = {}) {
      requireLogin();
      return run("create playlist", async (s) => {
        const data = await write(s, "create playlist", "/playlist/create", {
          title: name,
          description: opts.description ?? "",
          privacyStatus: "PRIVATE",
          videoIds: [],
        });
        return stripVL(v.parse(CreateResult, data).playlistId);
      });
    },
  };
  return client;
}
