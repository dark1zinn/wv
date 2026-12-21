/**
 * Anonymous YouTube Music metadata client (PLAN §6.5) over youtubei.js InnerTube calls. Not used for stream URLs
 * (yt-dlp resolves those). One lazily created session per client; every HTTP request goes through a ≤ 2 req/s limiter.
 */
import type * as YtLib from "youtubei.js";
import type { ApiResponse, Innertube } from "youtubei.js";
import type { Logger } from "../../core/log.ts";
import { nullLogger } from "../../core/log.ts";
import type {
  AlbumDetail,
  ArtistDetail,
  ProviderAlbum,
  ProviderArtist,
  ProviderTrack,
  SearchKind,
  SearchResults,
} from "../types.ts";
import {
  albumPlaylistId,
  mapAlbumItem,
  mapAlbumPage,
  mapArtistItem,
  mapArtistPage,
  mapListTrack,
  mapPanelVideo,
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
  album(browseId: string): Promise<AlbumDetail | null>;
  artist(channelId: string): Promise<ArtistDetail | null>;
}

export type YtMusicErrorKind = "network" | "rate-limited" | "unavailable" | "parse";

export class YtMusicError extends Error {
  override readonly name = "YtMusicError";
  readonly kind: YtMusicErrorKind;
  readonly retryAfterMs?: number;

  constructor(
    kind: YtMusicErrorKind,
    message: string,
    opts: { retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.kind = kind;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
  }
}

/** At most `requests` request starts in any `windowMs`; waits get up to `jitterMs` extra. */
export interface RateLimit {
  requests: number;
  windowMs: number;
  jitterMs: number;
}

export const DEFAULT_RATE_LIMIT: RateLimit = { requests: 2, windowMs: 1000, jitterMs: 150 };

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const realClock: Clock = { now: Date.now, sleep: (ms) => Bun.sleep(ms) };

/**
 * Token bucket of `requests` tokens where each token comes back `windowMs` after it was spent, so no window of that
 * length ever sees more than `requests` starts. Callers are served strictly in order.
 */
export function createRateLimiter(limit: RateLimit, clock: Clock = realClock): () => Promise<void> {
  const spent: number[] = [];
  let tail: Promise<void> = Promise.resolve();
  return () => {
    tail = tail.then(async () => {
      if (spent.length >= limit.requests) {
        const oldest = spent.shift() ?? 0;
        const wait = oldest + limit.windowMs - clock.now();
        if (wait > 0) await clock.sleep(wait + Math.random() * limit.jitterMs);
      }
      spent.push(clock.now());
    });
    return tail;
  };
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface YtMusicClientOptions {
  log?: Logger;
  /** HTTP transport; tests pass one that serves recorded responses. */
  fetch?: FetchLike;
  rateLimit?: RateLimit;
  clock?: Clock;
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

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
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

  const limitedFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    await acquire();
    let res: Response;
    try {
      res = await transport(input, init);
    } catch (e) {
      throw new YtMusicError("network", `YouTube Music request failed: ${errorText(e)}`, {
        cause: e,
      });
    }
    if (res.ok) return res;
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), clock.now());
      throw new YtMusicError("rate-limited", "YouTube Music rate limit (HTTP 429)", {
        retryAfterMs,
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
      });
      return { lib, yt };
    })();
    session = created;
    created.catch(() => {
      if (session === created) session = undefined;
    });
    return created;
  };

  /** Runs one operation; recreates a rejected session once, then maps every failure to a YtMusicError. */
  async function run<T>(op: string, fn: (s: Session) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let current: Promise<Session> | undefined;
      try {
        current = getSession();
        return await fn(await current);
      } catch (e) {
        if (e instanceof YtMusicError) throw e;
        if (e instanceof HttpStatusError) {
          if (attempt === 0 && SESSION_REJECTED[e.status]) {
            log.warn("ytm: session rejected, recreating", { op, status: e.status });
            if (session === current) session = undefined;
            continue;
          }
          throw new YtMusicError("unavailable", `YouTube Music ${op}: HTTP ${e.status}`, {
            cause: e,
          });
        }
        throw new YtMusicError("parse", `YouTube Music ${op}: ${errorText(e)}`, { cause: e });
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
  };
  return client;
}
