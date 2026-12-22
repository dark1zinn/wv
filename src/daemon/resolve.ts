import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { Logger } from "../core/log.ts";
import { type ScoredCandidate, THRESHOLDS } from "../core/match/score.ts";
import { getTracks, type TrackView } from "../db/repo/library.ts";
import {
  deleteLink,
  dropCachedStream,
  linkByExternalId,
  getCachedStream,
  linksForTrack,
  putCachedStream,
  saveCandidates,
  upsertLink,
} from "../db/repo/links.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { TrackSource } from "../ipc/protocol.ts";
import type { Playable } from "../providers/types.ts";
import { YtdlpError } from "../tools/ytdlp.ts";
import { matchTarget } from "./catalog.ts";
import { isOfflineError, type Network, offlineError } from "./network.ts";
import { SpotifyPlaybackError, type SpotifyFailure, type SpotifySource } from "./engine/spotify.ts";
import type { StreamSource } from "./streams.ts";
import type { YtMusicApi } from "./ytmusic.ts";

/**
 * Source resolution (PLAN §6.1, §8.2): walks `sources.order` and returns the first thing that plays — a local file,
 * or a YouTube Music stream for the track's linked (or freshly matched) video. Fallback chain per track:
 * local file → cached URL → fresh resolve → next candidate.
 */

/** Re-resolve cached URLs with less than this left (PLAN §8.2). */
const MIN_URL_LIFE_MS = 10 * 60_000;
/**
 * After YouTube throttles us (bot check, HTTP 429) no new stream is resolved for this long: every extra request
 * prolongs the flag. Cached URLs keep working.
 */
const THROTTLE_COOLDOWN_MS = 2 * 60_000;
/** After Spotify couldn't play, tracks go to the next source for this long before it is asked again. */
const SPOTIFY_COOLDOWN_MS: Record<Exclude<SpotifyFailure, "track">, number> = {
  "no-device": 30_000,
  restricted: 60_000,
  unavailable: 60_000,
  "rate-limited": 60_000,
  premium: 60 * 60_000,
  auth: 10 * 60_000,
};
/** A track Spotify refused (region, removed). */
const SPOTIFY_TRACK_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * An error that isn't about one track: every track from the provider would fail the same way (throttling, a missing
 * dependency). Callers stop instead of skipping through the queue.
 */
export function isProviderWide(e: RpcError): boolean {
  if (
    e.code === RpcCode.DEPENDENCY_MISSING ||
    e.code === RpcCode.UNSUPPORTED ||
    e.code === RpcCode.AUTH_REQUIRED ||
    e.code === RpcCode.BUSY
  )
    return true;
  const data = e.data as { scope?: unknown } | undefined;
  return e.code === RpcCode.PROVIDER_ERROR && data?.scope === "provider";
}

/** A video to download for a track; `match` is set for a fresh matcher candidate that isn't linked yet. */
export interface VideoCandidate {
  videoId: string;
  /** Linked by wv itself (not manual/pinned): a dead one may be dropped. */
  automatic: boolean;
  match?: { confidence: number; kind: string | null };
}

export interface Resolution {
  item: Playable;
  source: TrackSource;
  /** Matcher confidence for matched streams; null for files and exact links. */
  confidence: number | null;
  /** Played below the auto threshold (0.55–0.72): shown with ⚠. */
  flagged: boolean;
}

export interface ResolverOptions {
  db: Database;
  log: Logger;
  /** `sources.order` now; unknown sources are skipped. */
  sources: () => readonly string[];
  /** Spotify as a source; tried just before YouTube Music unless `sources.order` places it. */
  spotify?: SpotifySource | null;
  /** Spotify stopped being usable: say so once; tracks play from the next source meanwhile. */
  onSpotifyDown?: (message: string) => void;
  ytmusic: Pick<YtMusicApi, "candidates"> | null;
  streams: StreamSource | null;
  /** Offline, only local files resolve; failures that turn out to be the outage teach nothing. */
  network?: Network | null;
  now?: () => number;
  fileExists?: (path: string) => boolean;
}

export class Resolver {
  readonly #o: ResolverOptions;
  readonly #now: () => number;
  readonly #inflight = new Map<number, Promise<Resolution>>();
  /** No new streams are resolved before this (epoch ms); see THROTTLE_COOLDOWN_MS. */
  #cooldownUntil = 0;
  #cooldownError: RpcError | null = null;
  #cooldownSetAt = 0;
  /** Spotify isn't asked before this (epoch ms). */
  #spotifyDownUntil = 0;
  #spotifyDownSetAt = 0;
  /** The outage the user was told about; null once Spotify played again. */
  #spotifyReported: SpotifyFailure | null = null;
  /** Tracks Spotify can't play → until when. */
  readonly #notOnSpotify = new Map<number, number>();

  constructor(opts: ResolverOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    opts.network?.onChange((online, since) => {
      if (online) this.#networkBack(since);
    });
  }

  #offline(): boolean {
    return this.#o.network?.online === false;
  }

  /**
   * After a failure that could be the network: true when the probe says it is (the failure says nothing about the
   * track, video or provider then).
   */
  async #isOutage(e: unknown): Promise<boolean> {
    if (isOfflineError(e)) return true;
    const net = this.#o.network;
    if (!net) return false;
    if (e instanceof RpcError) {
      const scope = (e.data as { scope?: unknown } | undefined)?.scope;
      const maybe =
        e.code === RpcCode.INTERNAL || (e.code === RpcCode.PROVIDER_ERROR && scope !== "provider");
      if (!maybe) return false;
    }
    return !(await net.suspect(e));
  }

  /** The internet is back: cooldowns started during the outage were its doing. */
  #networkBack(since: number): void {
    if (this.#cooldownSetAt >= since) {
      this.#cooldownUntil = 0;
      this.#cooldownError = null;
    }
    if (this.#spotifyDownSetAt >= since) {
      this.#spotifyDownUntil = 0;
      this.#spotifyReported = null;
    }
  }

  /** Something the engine can play for `trackId`. `fresh` skips cached stream URLs. */
  resolve(trackId: number, opts: { fresh?: boolean } = {}): Promise<Resolution> {
    if (opts.fresh) return this.#resolve(trackId, true);
    let p = this.#inflight.get(trackId);
    if (!p) {
      p = this.#resolve(trackId, false).finally(() => this.#inflight.delete(trackId));
      this.#inflight.set(trackId, p);
    }
    return p;
  }

  /** Warm the stream cache for upcoming tracks (PLAN §8.2 prefetch). Failures only get logged. */
  prefetch(trackIds: number[]): void {
    if (this.#now() < this.#cooldownUntil || this.#offline()) return;
    for (const id of trackIds) {
      this.resolve(id).catch((e: unknown) =>
        this.#o.log.debug("prefetch failed", { track: id, error: String(e) }),
      );
    }
  }

  /**
   * YouTube Music videos to download for a track, best first: its links, else fresh matcher candidates. Downloads
   * keep a file for good, so only confident ones count (no flagged 0.55–0.72 matches), and a video another track is
   * linked to is that track's, never this one's. A candidate is linked only once it downloads (`confirmVideo`).
   */
  async videoCandidates(trackId: number): Promise<VideoCandidate[]> {
    const { db } = this.#o;
    const track = getTracks(db, [trackId])[0];
    if (!track) throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${trackId}`);
    const linked = linksForTrack(db, trackId, "ytmusic").filter(
      (l) => l.method !== "matcher" || l.confidence >= THRESHOLDS.play,
    );
    if (linked.length > 0)
      return linked.map((l) => ({
        videoId: l.externalId,
        automatic: l.method !== "manual" && !l.pinned,
      }));
    const yt = this.#o.ytmusic;
    if (!yt)
      throw new RpcError(RpcCode.UNSUPPORTED, "YouTube Music is disabled (providers.ytmusic)");
    if (this.#offline()) throw offlineError();
    this.#checkCooldown();
    let scored: ScoredCandidate[];
    try {
      scored = await yt.candidates(matchTarget(track));
    } catch (e) {
      if (await this.#isOutage(asRpcError(e))) throw offlineError();
      throw e;
    }
    const now = this.#now();
    saveCandidates(db, trackId, "ytmusic", scored.map(candidateRow), now);
    const good = scored.filter((c) => {
      if (c.score < THRESHOLDS.play) return false;
      const owner = linkByExternalId(db, "ytmusic", c.candidate.id);
      return !owner || owner.trackId === trackId;
    });
    if (good.length === 0) {
      const best = scored[0];
      throw new RpcError(
        RpcCode.NOT_FOUND,
        best
          ? `no confident YouTube Music match for "${track.title}" (best ${best.score.toFixed(2)}); link one with wv link`
          : `YouTube Music has nothing like "${track.title}"`,
      );
    }
    return good.map((c) => ({
      videoId: c.candidate.id,
      automatic: true,
      match: { confidence: c.score, kind: c.candidate.kind ?? null },
    }));
  }

  /** Ask the matcher again for a track's YouTube Music candidates and store them (fix-match dialog, PLAN §17.2). */
  async refreshCandidates(trackId: number): Promise<void> {
    const { db } = this.#o;
    const track = getTracks(db, [trackId])[0];
    if (!track) throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${trackId}`);
    const yt = this.#o.ytmusic;
    if (!yt)
      throw new RpcError(RpcCode.UNSUPPORTED, "YouTube Music is disabled (providers.ytmusic)");
    this.#checkCooldown();
    const scored = await yt.candidates(matchTarget(track)).catch((e: unknown) => {
      throw asRpcError(e);
    });
    saveCandidates(db, trackId, "ytmusic", scored.map(candidateRow), this.#now());
  }

  /** A playable stream for any YouTube video (match previews); cached like track streams. */
  async stream(videoId: string): Promise<Playable> {
    const streams = this.#o.streams;
    if (!streams)
      throw new RpcError(RpcCode.UNSUPPORTED, "YouTube Music is disabled (providers.ytmusic)");
    if (this.#offline()) throw offlineError();
    try {
      return await this.#stream(videoId, streams, false);
    } catch (e) {
      const err = asRpcError(e);
      throw (await this.#isOutage(err)) ? offlineError() : err;
    }
  }

  /** A matched candidate downloaded fine: it's the track's video from now on (playback uses it too). */
  confirmVideo(trackId: number, c: VideoCandidate): void {
    if (!c.match) return;
    upsertLink(
      this.#o.db,
      {
        trackId,
        provider: "ytmusic",
        externalId: c.videoId,
        kind: c.match.kind,
        method: "matcher",
        confidence: c.match.confidence,
      },
      this.#now(),
    );
    this.#o.log.info("matched track on YouTube Music for download", {
      track: trackId,
      video: c.videoId,
      score: Math.round(c.match.confidence * 1000) / 1000,
    });
  }

  /** A video turned out unavailable: an automatic link to it is dead. */
  dropVideo(videoId: string): void {
    deleteLink(this.#o.db, "ytmusic", videoId);
  }

  /**
   * Spotify couldn't play `trackId`: resolving it again gives the next source. An outage is reported once; a single
   * track that isn't available there only falls through.
   */
  spotifyFailed(trackId: number, e: unknown): void {
    const err =
      e instanceof SpotifyPlaybackError
        ? e
        : new SpotifyPlaybackError("unavailable", e instanceof Error ? e.message : String(e));
    this.#o.log.info("Spotify can't play; using the next source", {
      track: trackId,
      reason: err.reason,
      error: err.message,
    });
    if (err.reason === "track") {
      this.#notOnSpotify.set(trackId, this.#now() + SPOTIFY_TRACK_COOLDOWN_MS);
      return;
    }
    this.#o.spotify?.report(err);
    this.#spotifyDownSetAt = this.#now();
    this.#spotifyDownUntil =
      this.#spotifyDownSetAt + Math.max(err.retryAfterMs ?? 0, SPOTIFY_COOLDOWN_MS[err.reason]);
    if (this.#spotifyReported === err.reason) return;
    this.#spotifyReported = err.reason;
    this.#o.onSpotifyDown?.(err.message);
  }

  /** Spotify started a track: the next outage is news again. */
  spotifyPlays(): void {
    this.#spotifyReported = null;
    this.#o.spotify?.report(null);
  }

  /** The Spotify settings or login changed: ask it again right away. */
  resetSpotify(): void {
    this.#spotifyDownUntil = 0;
    this.#spotifyReported = null;
    this.#notOnSpotify.clear();
  }

  /** Forget cached stream URLs of a track (its URL got a 403 or failed to load). */
  invalidate(trackId: number): void {
    for (const l of linksForTrack(this.#o.db, trackId, "ytmusic"))
      dropCachedStream(this.#o.db, "ytmusic", l.externalId);
  }

  async #resolve(trackId: number, fresh: boolean): Promise<Resolution> {
    const track = getTracks(this.#o.db, [trackId])[0];
    if (!track) throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${trackId}`);
    let lastError: RpcError | null = null;
    // Sources that need the internet are passed over without asking them.
    let offline = this.#offline();
    for (const source of this.#order()) {
      if (source !== "local" && offline) continue;
      if (source === "local") {
        const exists = this.#o.fileExists ?? existsSync;
        if (track.path && exists(track.path)) {
          return {
            item: { kind: "file", path: track.path },
            source: "local",
            confidence: null,
            flagged: false,
          };
        }
      } else if (source === "spotify") {
        const r = await this.#spotify(track);
        if (r) return r;
        offline = this.#offline();
      } else if (source === "ytmusic" && this.#o.streams) {
        try {
          return await this.#ytmusic(track, this.#o.streams, fresh);
        } catch (e) {
          const err = asRpcError(e);
          if (await this.#isOutage(err)) {
            offline = true;
            continue;
          }
          lastError = err;
          this.#o.log.debug("ytmusic source failed", { track: trackId, error: lastError.message });
          // A broken yt-dlp may be updated any moment: the next try asks again at once.
          const broken = e instanceof YtdlpError && e.kind === "broken";
          const throttled =
            !broken && isProviderWide(lastError) && lastError.code === RpcCode.PROVIDER_ERROR;
          if (throttled && this.#now() >= this.#cooldownUntil) this.#startCooldown(lastError);
        }
      }
    }
    if (offline) throw offlineError(track.title);
    throw (
      lastError ??
      new RpcError(
        RpcCode.NOT_FOUND,
        `nothing can play "${track.title}" (no local file or stream source)`,
      )
    );
  }

  /** `sources.order`, with Spotify in it exactly when it's turned on. */
  #order(): readonly string[] {
    const order = this.#o.sources();
    if (!this.#o.spotify?.enabled()) return order.filter((s) => s !== "spotify");
    if (order.includes("spotify")) return order;
    const at = order.indexOf("ytmusic");
    return at < 0 ? [...order, "spotify"] : order.toSpliced(at, 0, "spotify");
  }

  /** The track on Spotify; null when it isn't linked there or Spotify can't play now (the next source does). */
  async #spotify(track: TrackView): Promise<Resolution | null> {
    const now = this.#now();
    if (now < this.#spotifyDownUntil || now < (this.#notOnSpotify.get(track.id) ?? 0)) return null;
    const link = linksForTrack(this.#o.db, track.id, "spotify").find(
      (l) => l.method !== "matcher" || l.confidence >= THRESHOLDS.play,
    );
    if (!link) return null;
    try {
      const item = await this.#o.spotify!.playable(link.externalId);
      return {
        item,
        source: "spotify",
        confidence: link.method === "matcher" ? link.confidence : null,
        flagged: false,
      };
    } catch (e) {
      // Spotify being unreachable may be the whole internet: then nothing is held against Spotify.
      const maybeNetwork = !(e instanceof SpotifyPlaybackError) || e.reason === "unavailable";
      if (maybeNetwork && this.#o.network && !(await this.#o.network.suspect(e))) return null;
      this.spotifyFailed(track.id, e);
      return null;
    }
  }

  async #ytmusic(track: TrackView, streams: StreamSource, fresh: boolean): Promise<Resolution> {
    const { db, log } = this.#o;
    const tried = new Set<string>();
    const attempt = async (
      videoId: string,
      confidence: number | null,
      automatic: boolean,
    ): Promise<Resolution | null> => {
      tried.add(videoId);
      try {
        const item = await this.#stream(videoId, streams, fresh);
        return {
          item,
          source: "ytmusic",
          confidence,
          flagged: confidence !== null && confidence < THRESHOLDS.play,
        };
      } catch (e) {
        // A video that's gone is a dead link: try the next one. Anything else (rate limit, missing yt-dlp) stops.
        if (!(e instanceof YtdlpError && e.kind === "unavailable")) throw e;
        log.info("linked video unavailable; trying the next candidate", {
          track: track.id,
          video: videoId,
          error: e.message,
        });
        if (automatic) deleteLink(db, "ytmusic", videoId);
        return null;
      }
    };

    for (const l of linksForTrack(db, track.id, "ytmusic")) {
      if (l.confidence < THRESHOLDS.flag && l.method === "matcher") continue;
      const r = await attempt(
        l.externalId,
        l.method === "matcher" ? l.confidence : null,
        l.method !== "manual" && !l.pinned,
      );
      if (r) return r;
    }

    const yt = this.#o.ytmusic;
    if (!yt)
      throw new RpcError(RpcCode.UNSUPPORTED, "YouTube Music is disabled (providers.ytmusic)");
    this.#checkCooldown();
    const scored = await yt.candidates(matchTarget(track));
    const now = this.#now();
    saveCandidates(db, track.id, "ytmusic", scored.map(candidateRow), now);
    for (const c of scored) {
      if (c.score < THRESHOLDS.flag) break;
      if (tried.has(c.candidate.id)) continue;
      upsertLink(
        db,
        {
          trackId: track.id,
          provider: "ytmusic",
          externalId: c.candidate.id,
          kind: c.candidate.kind ?? null,
          method: "matcher",
          confidence: c.score,
        },
        now,
      );
      log.info("matched track on YouTube Music", {
        track: track.id,
        video: c.candidate.id,
        score: Math.round(c.score * 1000) / 1000,
      });
      const r = await attempt(c.candidate.id, c.score, true);
      if (r) return r;
    }
    const best = scored[0];
    throw new RpcError(
      RpcCode.NOT_FOUND,
      best
        ? `no confident YouTube Music match for "${track.title}" (best ${best.score.toFixed(2)})`
        : `YouTube Music has nothing like "${track.title}"`,
    );
  }

  #startCooldown(e: RpcError) {
    const data = e.data as { retryAfter?: unknown } | undefined;
    const ms = typeof data?.retryAfter === "number" ? data.retryAfter * 1000 : THROTTLE_COOLDOWN_MS;
    // Keep the longest one when several requests fail together.
    this.#cooldownUntil = Math.max(this.#cooldownUntil, this.#now() + ms);
    this.#cooldownError = e;
    this.#cooldownSetAt = this.#now();
    this.#o.log.warn("YouTube is throttling; pausing new stream lookups", {
      seconds: Math.round(ms / 1000),
      error: e.message,
    });
  }

  /** During a cooldown, fail at once with the throttling error instead of asking YouTube again. */
  #checkCooldown() {
    const left = this.#cooldownUntil - this.#now();
    if (left <= 0 || !this.#cooldownError) return;
    throw new RpcError(
      RpcCode.PROVIDER_ERROR,
      `${this.#cooldownError.message} (not retrying for ${Math.ceil(left / 1000)} s)`,
      { provider: "ytmusic", scope: "provider", retryAfter: Math.ceil(left / 1000) },
    );
  }

  async #stream(videoId: string, streams: StreamSource, fresh: boolean): Promise<Playable> {
    const { db } = this.#o;
    const now = this.#now();
    if (!fresh) {
      const cached = getCachedStream(db, "ytmusic", videoId, streams.format);
      if (cached && cached.expiresAt - now > MIN_URL_LIFE_MS)
        return {
          kind: "url",
          url: cached.url,
          headers: cached.headers,
          expiresAt: cached.expiresAt,
          ...(cached.audio ? { format: cached.audio } : {}),
        };
    }
    this.#checkCooldown();
    // `fresh` follows a URL that failed: take the thorough way.
    const s = await streams.resolve(videoId, { thorough: fresh });
    putCachedStream(db, "ytmusic", videoId, streams.format, {
      url: s.url,
      headers: s.headers,
      expiresAt: s.expiresAt,
      audio: s.format,
    });
    return {
      kind: "url",
      url: s.url,
      headers: s.headers,
      expiresAt: s.expiresAt,
      format: s.format,
    };
  }
}

/** A scored candidate as stored: score terms plus what the fix-match dialog shows of the video. */
function candidateRow(c: ScoredCandidate) {
  const v = c.candidate;
  return {
    externalId: v.id,
    score: c.score,
    features: c.features,
    video: {
      title: v.title,
      channel: v.artists[0]?.name ?? null,
      durationMs: v.durationMs,
      // A positive type term on a non-song is the artist's own channel (score.ts TYPE_OFFICIAL_VIDEO).
      kind:
        v.kind === "song"
          ? "song"
          : c.features.type > 0
            ? `${v.kind ?? "video"} · official artist`
            : (v.kind ?? null),
    },
  };
}

function asRpcError(e: unknown): RpcError {
  if (e instanceof RpcError) return e;
  if (e instanceof YtdlpError) {
    if (e.kind === "rate-limited" || e.kind === "bot-check")
      return new RpcError(RpcCode.PROVIDER_ERROR, `YouTube is throttling requests: ${e.message}`, {
        provider: "ytmusic",
        scope: "provider",
      });
    if (e.kind === "spawn")
      return new RpcError(RpcCode.DEPENDENCY_MISSING, e.message, {
        name: "yt-dlp",
        hint: "wv doctor --fix",
      });
    const broken = e.kind === "broken";
    const hint =
      broken || e.kind === "extractor" || e.kind === "format" ? " (try: wv update-tools)" : "";
    return new RpcError(RpcCode.PROVIDER_ERROR, `yt-dlp: ${e.message}${hint}`, {
      provider: "ytmusic",
      ...(broken ? { scope: "provider" } : {}),
    });
  }
  return new RpcError(RpcCode.INTERNAL, e instanceof Error ? e.message : String(e));
}
