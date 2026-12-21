import type { Database } from "bun:sqlite";
import type { Logger } from "../core/log.ts";
import { linkByExternalId } from "../db/repo/links.ts";
import type { RepeatMode } from "../ipc/protocol.ts";
import type { ProviderTrack } from "../providers/types.ts";
import type { QueueItem } from "./queue.ts";

/**
 * Autoplay (PLAN §6.5 up-next/radio, `playback.autoplay`): once the queue is about to run out, a few YouTube Music
 * radio tracks for its last track are kept ready, imported into the catalog; the player appends them when playback
 * reaches the end. Everything here is best effort: failures are logged and simply leave no suggestions.
 */

export const AUTOPLAY_SOURCE = "YT Music radio";
/** Suggestions kept ready. */
const KEEP = 5;
/** Radio tracks asked for: enough to still have KEEP after dropping what's queued or recently played. */
const FETCH = 25;
/** Suggestions are computed once this many items or fewer follow the current one. */
const LOOKAHEAD = 2;
/** Recent plays that are never suggested again. */
const RECENT_PLAYS = 50;
/** Queue items (from the end) tried as the radio seed; local-only tracks without a YouTube Music match are skipped. */
const SEED_TRIES = 3;

export interface RadioSource {
  radio(videoId: string, limit: number): Promise<ProviderTrack[]>;
}

export interface AutoplayOptions {
  db: Database;
  log: Logger;
  /** `playback.autoplay`, read live (config can change at runtime). */
  enabled: () => boolean;
  radio: RadioSource;
  /** The YouTube Music video for a track (its link, else a fresh confident match), or null; may throw. */
  videoFor: (trackId: number) => Promise<string | null>;
  importTrack: (t: ProviderTrack) => number;
  /** The suggestions changed. */
  onChange: () => void;
}

/** What the queue looks like to autoplay. */
export interface QueueState {
  items: readonly QueueItem[];
  index: number;
  repeat: RepeatMode;
}

export class Autoplay {
  readonly #o: AutoplayOptions;
  #items: number[] = [];
  /** uid of the last queue item the current (or in-flight) suggestions are for; null when none are wanted. */
  #seedUid: number | null = null;
  /** Bumped whenever the wanted seed changes; a computation for an older one is dropped. */
  #seq = 0;

  constructor(opts: AutoplayOptions) {
    this.#o = opts;
  }

  get enabled(): boolean {
    return this.#o.enabled();
  }

  /** Suggested track ids, in play order. */
  get items(): readonly number[] {
    return this.#items;
  }

  /**
   * The queue changed or moved on: start computing suggestions when it is about to run out (≤ 2 items after the
   * current one, repeat off), drop them when they can't be used. Never throws; the work runs in the background.
   */
  update(q: QueueState) {
    const last = q.items.at(-1);
    const wanted =
      this.#o.enabled() &&
      q.repeat === "off" &&
      last !== undefined &&
      q.items.length - 1 - q.index <= LOOKAHEAD
        ? last.uid
        : null;
    if (wanted === this.#seedUid) return;
    this.#seedUid = wanted;
    const seq = ++this.#seq;
    if (this.#items.length > 0) {
      this.#items = [];
      this.#o.onChange();
    }
    if (wanted === null) return;
    // Seed candidates and exclusions are taken now: the queue may change while the radio loads.
    const tail = [...new Set(q.items.map((x) => x.trackId).reverse())].slice(0, SEED_TRIES);
    const exclude = new Set(q.items.map((x) => x.trackId));
    for (const id of this.#recentPlays()) exclude.add(id);
    void this.#compute(seq, tail, exclude);
  }

  /** Hands the suggestions over for appending (minus anything in `exclude`) and forgets them. */
  take(exclude: ReadonlySet<number>): number[] {
    const ids = this.#items.filter((id) => !exclude.has(id));
    this.#items = [];
    // The queue is about to grow: whatever comes next is computed for its new end.
    this.#seedUid = null;
    this.#seq++;
    return ids;
  }

  #recentPlays(): number[] {
    return this.#o.db
      .query<{ track_id: number }, [number]>(
        "SELECT track_id FROM plays WHERE track_id IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT ?",
      )
      .all(RECENT_PLAYS)
      .map((r) => r.track_id);
  }

  async #seedVideo(tail: number[]): Promise<string | null> {
    for (const trackId of tail) {
      try {
        const videoId = await this.#o.videoFor(trackId);
        if (videoId) return videoId;
      } catch (e) {
        this.#o.log.debug("autoplay: no YouTube Music video for a seed", {
          track: trackId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return null;
  }

  async #compute(seq: number, tail: number[], exclude: Set<number>) {
    try {
      const seed = await this.#seedVideo(tail);
      if (seq !== this.#seq) return;
      if (!seed) {
        this.#o.log.debug("autoplay: no track at the end of the queue is on YouTube Music");
        return;
      }
      const tracks = await this.#o.radio.radio(seed, FETCH);
      if (seq !== this.#seq) return;
      const picked: number[] = [];
      for (const t of tracks) {
        // Checked before importing, so excluded radio tracks don't land in the catalog.
        const linked = linkByExternalId(this.#o.db, t.provider, t.id);
        if (linked && exclude.has(linked.trackId)) continue;
        const id = this.#o.importTrack(t);
        if (exclude.has(id)) continue;
        exclude.add(id);
        picked.push(id);
        if (picked.length >= KEEP) break;
      }
      if (picked.length === 0) return;
      this.#items = picked;
      this.#o.onChange();
    } catch (e) {
      if (seq !== this.#seq) return;
      this.#o.log.warn("autoplay: couldn't load YouTube Music radio", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}
