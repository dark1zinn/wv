import type { Database } from "bun:sqlite";
import { largeArtUrl } from "../../core/art.ts";
import type { Logger } from "../../core/log.ts";
import { albumArtUrl, getTracks } from "../../db/repo/library.ts";
import { linksForTrack } from "../../db/repo/links.ts";
import type { Notifications, PlayerSnapshot } from "../../ipc/protocol.ts";
import { videoThumbnail } from "../art.ts";

/**
 * What Discord, MPRIS, notifications and scrobbling listen to (PLAN §19, §20): the player's own notifications, boiled
 * down to "what changed". Integrations never touch the player's internals, and a listener that throws never reaches it.
 */

export interface PlaybackChange {
  /** Another track is current (also: none any more). */
  track: boolean;
  /** playing / paused / stopped changed. */
  status: boolean;
  /**
   * The position is not where uninterrupted playback would have it, by this many ms (seek, repeat one starting over,
   * a stream that stalled); 0 when it is, or when the track changed.
   */
  jumpMs: number;
}

export type PlaybackListener = (s: PlayerSnapshot, change: PlaybackChange) => void;
export type ToastListener = (t: Notifications["toast"]) => void;

/** Facts about a track that are safe to show outside wv, plus its file. */
export interface TrackFacts {
  trackId: number;
  albumArtist: string | null;
  isrc: string | null;
  trackNo: number | null;
  /** Ids on the services, null when not linked. */
  spotifyId: string | null;
  videoId: string | null;
  /** Public https cover URL (about 512 px), null when the only art is a local file. */
  artUrl: string | null;
}

export interface HubOptions {
  db: Database;
  log: Logger;
  /** The player's current state. */
  snapshot: () => PlayerSnapshot;
  now?: () => number;
}

/** Smaller differences are timer jitter and mpv's position granularity, not a jump. */
const JUMP_MS = 1000;

export class PlaybackHub {
  readonly #o: HubOptions;
  readonly #now: () => number;
  readonly #listeners = new Set<PlaybackListener>();
  readonly #toasts = new Set<ToastListener>();
  #last: PlayerSnapshot | null = null;

  constructor(opts: HubOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
  }

  /** Called on every state change (also volume, shuffle, repeat: then every `change` field is false/0). */
  onPlayback(listener: PlaybackListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onToast(listener: ToastListener): () => void {
    this.#toasts.add(listener);
    return () => this.#toasts.delete(listener);
  }

  snapshot(): PlayerSnapshot {
    return this.#o.snapshot();
  }

  /** Position now, interpolated from the last sample while playing. */
  positionMs(s: PlayerSnapshot = this.snapshot()): number {
    const pos = s.status === "playing" ? s.positionMs + (this.#now() - s.sampledAt) : s.positionMs;
    return Math.max(0, s.durationMs === null ? pos : Math.min(pos, s.durationMs));
  }

  /** Every notification the player sends passes through here (daemon/main.ts). */
  notify<T extends keyof Notifications>(topic: T, params: Notifications[T]): void {
    if (topic === "toast") {
      const t = params as Notifications["toast"];
      this.#each(this.#toasts, (l) => l(t));
      return;
    }
    if (topic === "player.position") {
      // 4 Hz while playing: only a jump is news.
      const s = this.snapshot();
      const jumpMs = this.#jump(s);
      this.#last = s;
      if (jumpMs !== 0)
        this.#each(this.#listeners, (l) => l(s, { track: false, status: false, jumpMs }));
      return;
    }
    if (topic !== "player.state") return;
    const s = this.snapshot();
    const last = this.#last;
    const track = (s.track?.id ?? null) !== (last?.track?.id ?? null);
    const change = {
      track,
      status: s.status !== (last?.status ?? "stopped"),
      jumpMs: track ? 0 : this.#jump(s),
    };
    this.#last = s;
    this.#each(this.#listeners, (l) => l(s, change));
  }

  facts(trackId: number): TrackFacts | null {
    const { db } = this.#o;
    const t = getTracks(db, [trackId])[0];
    if (!t) return null;
    const videoId = linksForTrack(db, trackId, "ytmusic")[0]?.externalId ?? null;
    const album = t.albumId === null ? null : albumArtUrl(db, t.albumId);
    const art = album ? largeArtUrl(album, 512) : videoId && videoThumbnail(videoId);
    return {
      trackId,
      albumArtist: t.albumArtist,
      isrc: t.isrc,
      trackNo: t.trackNo,
      spotifyId: linksForTrack(db, trackId, "spotify")[0]?.externalId ?? null,
      videoId,
      artUrl: art?.startsWith("https://") ? art : null,
    };
  }

  #jump(s: PlayerSnapshot): number {
    const last = this.#last;
    if (!last || last.track?.id !== s.track?.id) return 0;
    const expected =
      last.status === "playing"
        ? last.positionMs + (s.sampledAt - last.sampledAt)
        : last.positionMs;
    const d = Math.round(s.positionMs - expected);
    return Math.abs(d) > JUMP_MS ? d : 0;
  }

  #each<L>(listeners: Set<L>, call: (l: L) => void): void {
    for (const l of listeners) {
      try {
        call(l);
      } catch (e) {
        this.#o.log.error("integration listener failed", { error: e });
      }
    }
  }
}
