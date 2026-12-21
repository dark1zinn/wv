import type { Logger } from "../core/log.ts";
import type { MatchTarget, ScoredCandidate } from "../core/match/score.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type {
  AlbumDetail,
  ArtistDetail,
  ProviderTrack,
  SearchKind,
  SearchResults,
} from "../providers/types.ts";
import type { MatchApi, MatchEvents } from "../workers/match.ts";
import { createWorkerClient, type WorkerClient, WorkerError } from "../workers/rpc.ts";

/**
 * YouTube Music access from the daemon (PLAN §6.5, §12): runs the `match` worker, restarts it when it dies
 * (at most 5 times per 5 minutes, then degraded), and maps worker failures to RPC errors.
 */

const RESTART_WINDOW_MS = 5 * 60_000;
/** A worker call may make a few rate-limited InnerTube requests; anything slower is a stalled connection. */
const CALL_TIMEOUT_MS = 20_000;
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

export class YtMusicService implements YtMusicApi {
  readonly #log: Logger;
  #worker: Worker | null = null;
  #client: WorkerClient<MatchApi, MatchEvents> | null = null;
  #restarts: number[] = [];
  #closed = false;
  readonly #tracks = new Map<string, ProviderTrack>();

  constructor(opts: { log: Logger }) {
    this.#log = opts.log;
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
    const worker = new Worker(new URL("../workers/match.ts", import.meta.url));
    const client = createWorkerClient<MatchApi, MatchEvents>(worker);
    client.onEvent((e) => this.#log[e.data.level](e.data.msg, e.data.fields));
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
        CALL_TIMEOUT_MS,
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
  const retryAfter = e instanceof WorkerError ? e.retryAfterMs : undefined;
  const data = {
    provider: "ytmusic",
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
