import type { Logger } from "../core/log.ts";
import type { MatchTarget, ScoredCandidate } from "../core/match/score.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type {
  AccountInfo,
  AccountProvider,
  AlbumDetail,
  ArtistDetail,
  LikedEntry,
  Page,
  PlaylistEntry,
  PlaylistRemoval,
  ProviderPlaylist,
  ProviderTrack,
  SearchKind,
  SearchResults,
} from "../providers/types.ts";
import type { Cookie } from "../tools/cookies.ts";
import type { MatchApi, MatchEvents } from "../workers/match.ts";
import {
  createWorkerClient,
  type RpcPort,
  type WorkerClient,
  WorkerError,
} from "../workers/rpc.ts";

/**
 * YouTube Music access from the daemon (PLAN §6.5, §12): runs the `match` worker, restarts it when it dies
 * (at most 5 times per 5 minutes, then degraded), keeps it logged in with the stored cookies, and maps worker failures
 * to RPC errors.
 */

const RESTART_WINDOW_MS = 5 * 60_000;
/** A worker call may make a few rate-limited InnerTube requests; anything slower is a stalled connection. */
const CALL_TIMEOUT_MS = 20_000;
/** Library pages queue behind other calls on the shared ≤ 2 req/s limiter and are larger; allow them longer. */
const LIBRARY_TIMEOUT_MS = 60_000;
/** Likes go one request per track through the ≤ 2 req/s limiter; each adds this much to the library timeout. */
const PER_LIKE_MS = 600;
const MAX_RESTARTS = 5;
/** Recently seen tracks, so playing a search hit doesn't need another lookup. */
const TRACK_CACHE = 500;

export interface YtMusicApi {
  search(q: string, kinds: SearchKind[], limit: number): Promise<SearchResults>;
  track(id: string): Promise<ProviderTrack | null>;
  album(id: string): Promise<AlbumDetail | null>;
  artist(id: string): Promise<ArtistDetail | null>;
  candidates(target: MatchTarget): Promise<ScoredCandidate[]>;
}

/** The parts of a `Worker` the service uses. */
export interface MatchWorker extends RpcPort {
  terminate(): void;
  unref(): void;
}

export interface YtMusicServiceOptions {
  log: Logger;
  /** Starts the `match` worker; tests inject an in-process one. */
  spawn?: () => MatchWorker;
}

const spawnMatchWorker = (): MatchWorker =>
  new Worker(new URL("../workers/match.ts", import.meta.url));

export class YtMusicService implements YtMusicApi, AccountProvider {
  readonly id = "ytmusic";
  readonly service = "ytmusic";
  readonly #log: Logger;
  readonly #spawnWorker: () => MatchWorker;
  #worker: MatchWorker | null = null;
  #client: WorkerClient<MatchApi, MatchEvents> | null = null;
  #restarts: number[] = [];
  #closed = false;
  #cookies: Cookie[] | null = null;
  readonly #tracks = new Map<string, ProviderTrack>();

  constructor(opts: YtMusicServiceOptions) {
    this.#log = opts.log;
    this.#spawnWorker = opts.spawn ?? spawnMatchWorker;
  }

  /**
   * Logs the worker in with these youtube.com cookies (anonymous when null). Remembered, so a restarted worker is
   * configured before its first call.
   */
  async setCookies(cookies: Cookie[] | null): Promise<void> {
    this.#cookies = cookies;
    const client = this.#client;
    if (!client) return;
    try {
      await client.call("configure", { cookies });
    } catch (e) {
      throw toRpcError(e);
    }
  }

  #spawn(): WorkerClient<MatchApi, MatchEvents> {
    if (this.#closed) throw new RpcError(RpcCode.BUSY, "the daemon is shutting down");
    if (this.#client && this.#worker) return this.#client;
    const now = Date.now();
    this.#restarts = this.#restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this.#restarts.length >= MAX_RESTARTS) {
      throw new RpcError(
        RpcCode.PROVIDER_ERROR,
        "YouTube Music is unavailable: its worker keeps crashing (see wv daemon logs)",
        { provider: "ytmusic" },
      );
    }
    const worker = this.#spawnWorker();
    const client = createWorkerClient<MatchApi, MatchEvents>(worker);
    client.onEvent((e) => this.#log[e.data.level](e.data.msg, e.data.fields));
    if (this.#cookies) {
      // Requests are handled in order, so this lands before the call that spawned the worker.
      client
        .call("configure", { cookies: this.#cookies })
        .catch((e: unknown) =>
          this.#log.warn("match worker: configuring the login failed", { error: String(e) }),
        );
    }
    const dead = () => {
      if (this.#worker !== worker) return;
      this.#worker = null;
      this.#client = null;
      if (!this.#closed) {
        this.#restarts.push(Date.now());
        this.#log.warn("match worker exited; it restarts on the next request");
      }
    };
    worker.addEventListener("error", dead);
    worker.addEventListener("close", dead);
    // The daemon exits on its own terms; an idle worker must not keep it alive.
    worker.unref();
    this.#worker = worker;
    this.#client = client;
    return client;
  }

  async #call<M extends keyof MatchApi & string>(
    method: M,
    params: MatchApi[M]["params"],
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<MatchApi[M]["result"]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new RpcError(RpcCode.PROVIDER_ERROR, "YouTube Music didn't answer in time", {
              provider: "ytmusic",
              scope: "provider",
            }),
          ),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([this.#spawn().call(method, params), timeout]);
    } catch (e) {
      throw toRpcError(e);
    } finally {
      clearTimeout(timer);
    }
  }

  #remember(tracks: ProviderTrack[]) {
    for (const t of tracks) {
      this.#tracks.delete(t.id);
      this.#tracks.set(t.id, t);
    }
    for (const key of this.#tracks.keys()) {
      if (this.#tracks.size <= TRACK_CACHE) break;
      this.#tracks.delete(key);
    }
  }

  async search(q: string, kinds: SearchKind[], limit: number): Promise<SearchResults> {
    const r = await this.#call("search", { q, kinds, limit });
    this.#remember(r.tracks);
    return r;
  }

  async track(id: string): Promise<ProviderTrack | null> {
    const cached = this.#tracks.get(id);
    if (cached) return cached;
    const t = await this.#call("track", { id });
    if (t) this.#remember([t]);
    return t;
  }

  /** YouTube Music radio for a video (PLAN §6.5 autoplay), seed excluded; works anonymously. */
  async radio(videoId: string, limit: number): Promise<ProviderTrack[]> {
    const tracks = await this.#call("radio", { videoId, limit });
    this.#remember(tracks);
    return tracks;
  }

  async album(id: string): Promise<AlbumDetail | null> {
    const a = await this.#call("album", { id });
    if (a) this.#remember(a.tracks);
    return a;
  }

  async artist(id: string): Promise<ArtistDetail | null> {
    const a = await this.#call("artist", { id });
    if (a) this.#remember(a.topTracks);
    return a;
  }

  async candidates(target: MatchTarget): Promise<ScoredCandidate[]> {
    const r = await this.#call("candidates", { target });
    this.#remember(r.map((c) => c.candidate));
    return r;
  }

  account(): Promise<AccountInfo> {
    return this.#call("account", {}, LIBRARY_TIMEOUT_MS);
  }

  myPlaylists(cursor?: string): Promise<Page<ProviderPlaylist>> {
    return this.#call(
      "libraryPlaylists",
      cursor === undefined ? {} : { cursor },
      LIBRARY_TIMEOUT_MS,
    );
  }

  playlist(id: string): Promise<ProviderPlaylist | null> {
    return this.#call("playlist", { id }, LIBRARY_TIMEOUT_MS);
  }

  async playlistItems(id: string, cursor?: string): Promise<Page<PlaylistEntry>> {
    const page = await this.#call(
      "playlistItems",
      cursor === undefined ? { id } : { id, cursor },
      LIBRARY_TIMEOUT_MS,
    );
    this.#remember(page.items.map((e) => e.track));
    return page;
  }

  async likedTracks(cursor?: string): Promise<Page<LikedEntry>> {
    const page = await this.#call(
      "likedTracks",
      cursor === undefined ? {} : { cursor },
      LIBRARY_TIMEOUT_MS,
    );
    this.#remember(page.items.map((e) => e.track));
    return page;
  }

  /** Song search for linking canonical tracks (PLAN §10); anonymous when not logged in. */
  async searchTracks(q: string, limit: number): Promise<ProviderTrack[]> {
    const tracks = await this.#call("searchTracks", { q, limit });
    this.#remember(tracks);
    return tracks;
  }

  /** Plain lyrics of a video (PLAN §21 step 4), null when YouTube Music has none; anonymous when not logged in. */
  lyrics(videoId: string): Promise<string | null> {
    return this.#call("lyrics", { videoId });
  }

  setLiked(ids: string[], liked: boolean): Promise<void> {
    return this.#call("setLiked", { ids, liked }, LIBRARY_TIMEOUT_MS + ids.length * PER_LIKE_MS);
  }

  playlistAdd(playlistId: string, ids: string[]): Promise<void> {
    return this.#call("playlistAdd", { playlistId, ids }, LIBRARY_TIMEOUT_MS);
  }

  playlistRemove(playlistId: string, items: PlaylistRemoval[]): Promise<void> {
    return this.#call("playlistRemove", { playlistId, items }, LIBRARY_TIMEOUT_MS);
  }

  createPlaylist(name: string, opts: { description?: string } = {}): Promise<string> {
    return this.#call(
      "createPlaylist",
      opts.description === undefined ? { name } : { name, description: opts.description },
      LIBRARY_TIMEOUT_MS,
    );
  }

  close(): void {
    this.#closed = true;
    this.#worker?.terminate();
    this.#worker = null;
    this.#client = null;
  }
}

function toRpcError(e: unknown): RpcError {
  if (e instanceof RpcError) return e;
  const message = e instanceof Error ? e.message : String(e);
  const kind = e instanceof WorkerError ? e.kind : undefined;
  if (kind === "auth") {
    return new RpcError(
      RpcCode.AUTH_REQUIRED,
      `YouTube Music login required (${message}); run \`wv login ytmusic\``,
      { provider: "ytmusic" },
    );
  }
  const retryAfter = e instanceof WorkerError ? e.retryAfterMs : undefined;
  const data = {
    provider: "ytmusic",
    // The account may not do this (e.g. edit someone else's playlist); retrying won't help.
    ...(kind === "forbidden" ? { kind } : {}),
    // Throttling and a dead network affect every request, not just this one.
    ...(kind === "rate-limited" || kind === "network" ? { scope: "provider" } : {}),
    ...(retryAfter !== undefined ? { retryAfter: Math.ceil(retryAfter / 1000) } : {}),
  };
  const text =
    kind === "rate-limited"
      ? "YouTube Music is rate limiting requests; try again shortly"
      : kind === "network"
        ? `can't reach YouTube Music: ${message}`
        : `YouTube Music: ${message}`;
  return new RpcError(RpcCode.PROVIDER_ERROR, text, data);
}
