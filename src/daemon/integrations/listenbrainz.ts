import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/log.ts";
import type { SecretStore } from "../../core/secrets.ts";
import { VERSION } from "../../core/version.ts";
import {
  countQueuedListens,
  deleteQueuedListens,
  enqueueListen,
  queuedListens,
} from "../../db/repo/listenbrainz.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import type { PlayerSnapshot, TrackInfo } from "../../ipc/protocol.ts";
import type { PlaybackChange, PlaybackHub } from "./hub.ts";

/**
 * ListenBrainz scrobbling (PLAN §20): `playing_now` when a track starts, a listen once it was played for more than
 * half its length or 4 minutes. Listens ListenBrainz can't take right now wait in the DB and go later in batches.
 */

export interface ListenBrainzOptions {
  hub: PlaybackHub;
  secrets: SecretStore;
  log: Logger;
  db: Database;
  fetch?: typeof fetch;
  now?: () => number;
  baseUrl?: string;
}

export const LISTENBRAINZ_TOKEN_SECRET = "listenbrainz:token";
const BASE_URL = "https://api.listenbrainz.org";

/** ListenBrainz's rules for a listen. */
const MIN_TRACK_MS = 30_000;
const LISTEN_AFTER_MS = 240_000;
/** Rapid skips announce only the track that stays. */
const PLAYING_NOW_DELAY_MS = 1000;
/**
 * Backwards to within this of the start, from within this of the end: the track started over (repeat one), a new
 * play rather than a seek.
 */
const RESTART_MS = 3000;
const QUEUE_MAX = 5000;
const BATCH = 100;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const RATE_LIMIT_DEFAULT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const CLOSE_WAIT_MS = 1000;

type ListenType = "single" | "playing_now" | "import";
type Outcome = "ok" | "retry" | "drop" | "auth";

interface Listen {
  listened_at?: number;
  track_metadata: {
    artist_name: string;
    track_name: string;
    release_name?: string;
    additional_info: Record<string, unknown>;
  };
}

/** One play of the current track: wall time spent playing, pauses and seeks not counted. */
interface Play {
  track: TrackInfo;
  durationMs: number;
  /** Epoch ms it first played; null while it hasn't (loading, restored paused). */
  startedAt: number | null;
  playedMs: number;
  /** Epoch ms it has been playing since, null while not playing. */
  since: number | null;
  /** Listened (or can't be: too short); nothing more to do for this play. */
  done: boolean;
}

export class ListenBrainzService {
  readonly #o: ListenBrainzOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #base: string;
  readonly #abort = new AbortController();
  readonly #inflight = new Set<Promise<unknown>>();
  #off: (() => void) | null = null;
  #closed = false;
  #token: string | null = null;
  /** setToken ran: the token read at start is stale. */
  #tokenSet = false;
  #play: Play | null = null;
  #listenTimer: Timer | undefined;
  #nowTimer: Timer | undefined;
  #flushTimer: Timer | undefined;
  #flushing = false;
  #retryMs = RETRY_MIN_MS;
  /** No request before this (epoch ms): rate-limited. */
  #blockedUntil = 0;
  /** Last reachability, so the log says it once per change. */
  #reachable = true;

  constructor(opts: ListenBrainzOptions) {
    this.#o = opts;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#base = (opts.baseUrl ?? BASE_URL).replace(/\/+$/, "");
  }

  start(): void {
    if (this.#off || this.#closed) return;
    this.#off = this.#o.hub.onPlayback((s, change) => this.#onPlayback(s, change));
    this.#track(
      this.#o.secrets.get(LISTENBRAINZ_TOKEN_SECRET).then(
        (token) => {
          if (this.#tokenSet || this.#closed) return;
          this.#token = token;
          this.#flush();
        },
        (e: unknown) => this.#o.log.warn("ListenBrainz token unreadable", { error: e }),
      ),
    );
  }

  /** Validate, store and use a token; an empty one deletes it. */
  async setToken(token: string): Promise<{ user: string } | null> {
    const t = token.trim();
    if (!t) {
      await this.#o.secrets.delete(LISTENBRAINZ_TOKEN_SECRET);
      this.#tokenSet = true;
      this.#token = null;
      this.#o.log.info("ListenBrainz token removed");
      return null;
    }
    const user = await this.#validate(t);
    await this.#o.secrets.set(LISTENBRAINZ_TOKEN_SECRET, t);
    this.#tokenSet = true;
    this.#token = t;
    this.#o.log.info("ListenBrainz connected", { user });
    this.#flush();
    return { user };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#off?.();
    this.#off = null;
    clearTimeout(this.#listenTimer);
    clearTimeout(this.#nowTimer);
    clearTimeout(this.#flushTimer);
    // Aborted submissions land in the queue for the next start.
    this.#abort.abort();
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, CLOSE_WAIT_MS);
    await Promise.race([Promise.allSettled([...this.#inflight]), promise]);
    clearTimeout(timer);
  }

  async #validate(token: string): Promise<string> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}/1/validate-token`, {
        headers: { Authorization: `Token ${token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (e) {
      throw new RpcError(RpcCode.PROVIDER_ERROR, "ListenBrainz is unreachable", {
        reason: e instanceof Error ? e.message : String(e),
      });
    }
    if (res.status >= 500 || res.status === 429) {
      await res.body?.cancel();
      throw new RpcError(RpcCode.PROVIDER_ERROR, `ListenBrainz answered ${res.status}`);
    }
    const body = (await res.json().catch(() => null)) as {
      valid?: unknown;
      user_name?: unknown;
    } | null;
    if (!res.ok || body?.valid !== true || typeof body.user_name !== "string")
      throw new RpcError(RpcCode.INVALID_PARAMS, "ListenBrainz rejected this token");
    return body.user_name;
  }

  #onPlayback(s: PlayerSnapshot, change: PlaybackChange): void {
    const now = this.#now();
    let p = this.#play;
    if (p && (p.track.id !== s.track?.id || this.#restarted(p, s, change))) {
      this.#account(p, now, false);
      clearTimeout(this.#listenTimer);
      this.#play = p = null;
    }
    if (!s.track) return;
    if (!p) {
      p = { track: s.track, durationMs: 0, startedAt: null, playedMs: 0, since: null, done: false };
      this.#play = p;
    }
    // The engine's duration once known (the catalog's may be off for a video).
    p.durationMs = s.durationMs || s.track.durationMs;
    this.#account(p, now, s.status === "playing");
  }

  #restarted(p: Play, s: PlayerSnapshot, change: PlaybackChange): boolean {
    return (
      change.jumpMs < 0 &&
      s.positionMs < RESTART_MS &&
      s.positionMs - change.jumpMs >= p.durationMs - RESTART_MS
    );
  }

  /** Add the time played since the last call, then listen or set a timer for when the threshold is reached. */
  #account(p: Play, now: number, playing: boolean): void {
    if (p.since !== null) p.playedMs += now - p.since;
    p.since = playing ? now : null;
    if (playing && p.startedAt === null) {
      p.startedAt = now;
      clearTimeout(this.#nowTimer);
      this.#nowTimer = setTimeout(() => {
        if (this.#play === p) this.#playingNow(p);
      }, PLAYING_NOW_DELAY_MS);
      this.#nowTimer.unref();
    }
    clearTimeout(this.#listenTimer);
    if (p.done || p.durationMs < MIN_TRACK_MS) return;
    const need = Math.min(Math.floor(p.durationMs / 2) + 1, LISTEN_AFTER_MS);
    if (p.playedMs >= need) {
      p.done = true;
      this.#listen(p);
    } else if (playing) {
      this.#listenTimer = setTimeout(() => {
        if (this.#play === p && p.since !== null) this.#account(p, this.#now(), true);
      }, need - p.playedMs);
      this.#listenTimer.unref();
    }
  }

  #playingNow(p: Play): void {
    if (!this.#token || this.#now() < this.#blockedUntil) return;
    this.#track(this.#submit("playing_now", [this.#listenOf(p, false)]));
  }

  #listen(p: Play): void {
    if (!this.#token) return;
    const listen = this.#listenOf(p, true);
    const at = listen.listened_at ?? 0;
    if (this.#now() < this.#blockedUntil || countQueuedListens(this.#o.db) > 0) {
      this.#enqueue(at, listen);
      // A retry is already set: the listen goes with it.
      if (this.#flushTimer === undefined) this.#flush();
      return;
    }
    this.#track(
      this.#submit("single", [listen]).then((r) => {
        if (r === "retry" || r === "auth") {
          this.#enqueue(at, listen);
          if (r === "retry") this.#scheduleFlush();
        }
      }),
    );
  }

  #listenOf(p: Play, withTime: boolean): Listen {
    const t = p.track;
    const f = this.#o.hub.facts(t.id);
    const info: Record<string, unknown> = {
      media_player: "wv",
      submission_client: "wv",
      submission_client_version: VERSION,
      duration_ms: p.durationMs,
    };
    if (t.artists.length > 1) info.artist_names = t.artists;
    if (f?.isrc) info.isrc = f.isrc;
    if (f?.trackNo) info.tracknumber = f.trackNo;
    if (t.source === "ytmusic" && f?.videoId) {
      info.music_service = "music.youtube.com";
      info.origin_url = `https://music.youtube.com/watch?v=${f.videoId}`;
    } else if (t.source === "spotify" && f?.spotifyId) {
      info.music_service = "spotify.com";
      info.origin_url = `https://open.spotify.com/track/${f.spotifyId}`;
    }
    if (f?.spotifyId) info.spotify_id = `https://open.spotify.com/track/${f.spotifyId}`;
    const listen: Listen = {
      track_metadata: {
        artist_name: t.artists.join(", "),
        track_name: t.title,
        additional_info: info,
      },
    };
    if (t.album) listen.track_metadata.release_name = t.album;
    if (withTime) listen.listened_at = Math.floor((p.startedAt ?? this.#now()) / 1000);
    return listen;
  }

  #enqueue(listenedAt: number, listen: Listen): void {
    enqueueListen(this.#o.db, listenedAt, JSON.stringify(listen), QUEUE_MAX);
  }

  /** Retry when the rate limit resets, else after a growing backoff (offline, 5xx). */
  #scheduleFlush(): void {
    if (this.#closed) return;
    const blocked = this.#blockedUntil - this.#now();
    let wait = blocked;
    if (blocked <= 0) {
      wait = this.#retryMs;
      this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
    }
    clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.#flush();
    }, wait);
    this.#flushTimer.unref();
  }

  #flush(): void {
    if (this.#flushing) return;
    this.#flushing = true;
    this.#track(
      this.#drain().finally(() => {
        this.#flushing = false;
      }),
    );
  }

  /**
   * Send the queue oldest first, in batches, until it's empty or ListenBrainz can't take more now. A refused batch is
   * halved until the listen ListenBrainz refuses is alone, so only that one is dropped.
   */
  async #drain(): Promise<void> {
    let size = BATCH;
    while (!this.#closed && this.#token) {
      if (this.#now() < this.#blockedUntil) return this.#scheduleFlush();
      const batch = queuedListens(this.#o.db, size);
      if (batch.length === 0) return;
      const r = await this.#submit(
        "import",
        batch.map((b) => JSON.parse(b.listen) as Listen),
      );
      if (r === "retry") this.#scheduleFlush();
      if (r === "retry" || r === "auth") return;
      if (r === "drop" && batch.length > 1) {
        size = Math.ceil(batch.length / 2);
        continue;
      }
      if (r === "drop") size = BATCH;
      deleteQueuedListens(
        this.#o.db,
        batch.map((b) => b.id),
      );
    }
  }

  async #submit(type: ListenType, payload: Listen[]): Promise<Outcome> {
    const token = this.#token;
    if (!token) return "auth";
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}/1/submit-listens`, {
        method: "POST",
        headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ listen_type: type, payload }),
        signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch (e) {
      this.#reach(false, { error: e instanceof Error ? e.message : String(e) });
      return "retry";
    }
    const text = await res.text().catch(() => "");
    this.#rateLimit(res);
    if (res.ok) {
      this.#reach(true);
      this.#retryMs = RETRY_MIN_MS;
      return "ok";
    }
    if (res.status === 429) return "retry";
    if (res.status === 401) {
      if (this.#token === token) {
        this.#token = null;
        this.#o.log.warn(
          "ListenBrainz rejected the token; set a new one: wv config set integrations.listenbrainz_token <token>",
        );
      }
      return "auth";
    }
    if (res.status >= 500) {
      this.#reach(false, { status: res.status });
      return "retry";
    }
    // A refused batch is split by the caller; only a listen refused on its own is dropped.
    if (type !== "playing_now" && payload.length === 1)
      this.#o.log.warn("ListenBrainz refused a listen; dropped", {
        status: res.status,
        reason: text.slice(0, 200),
        track: payload[0]!.track_metadata.track_name,
      });
    return "drop";
  }

  /** X-RateLimit-*: when the window is used up (or on 429), nothing goes out before it resets. */
  #rateLimit(res: Response): void {
    const resetIn = Number(
      res.headers.get("X-RateLimit-Reset-In") ?? res.headers.get("Retry-After"),
    );
    const resetMs = Number.isFinite(resetIn) && resetIn > 0 ? resetIn * 1000 : null;
    if (res.status === 429 || res.headers.get("X-RateLimit-Remaining") === "0") {
      this.#blockedUntil = this.#now() + (resetMs ?? RATE_LIMIT_DEFAULT_MS);
      if (res.status === 429)
        this.#o.log.info("ListenBrainz rate limit; waiting", {
          ms: this.#blockedUntil - this.#now(),
        });
    }
  }

  #reach(ok: boolean, fields?: Record<string, unknown>): void {
    if (ok === this.#reachable) return;
    this.#reachable = ok;
    if (ok) this.#o.log.info("ListenBrainz reachable again; sending queued listens");
    else this.#o.log.warn("ListenBrainz unreachable; queueing listens", fields);
  }

  #track(p: Promise<unknown>): void {
    const tracked = p.catch((e: unknown) =>
      this.#o.log.error("ListenBrainz submission failed", { error: e }),
    );
    this.#inflight.add(tracked);
    void tracked.finally(() => this.#inflight.delete(tracked));
  }
}
