import type { Logger } from "../core/log.ts";

/** This many different videos failing to load within WINDOW_MS means YouTube changed, not that one video is odd. */
const LIMIT = 3;
const WINDOW_MS = 10 * 60_000;

export interface YoutubeHealthOptions {
  log: Logger;
  /** Called when YouTube starts or stops failing. */
  onChange: (failing: boolean) => void;
  now?: () => number;
}

/** Notices when songs from YouTube keep failing to load (PLAN §23), which usually means yt-dlp needs an update. */
export class YoutubeHealth {
  readonly #o: YoutubeHealthOptions;
  /** Video id → when it last failed. */
  readonly #failed = new Map<string, number>();
  #failing = false;

  constructor(opts: YoutubeHealthOptions) {
    this.#o = opts;
  }

  get failing(): boolean {
    return this.#failing;
  }

  /** Returns whether YouTube as a whole is failing, not only this video. */
  failure(videoId: string, error: Error): boolean {
    const now = (this.#o.now ?? Date.now)();
    this.#failed.set(videoId, now);
    for (const [id, at] of this.#failed) if (now - at > WINDOW_MS) this.#failed.delete(id);
    if (this.#failing || this.#failed.size < LIMIT) return this.#failing;
    this.#failing = true;
    this.#o.log.warn("songs from YouTube keep failing to load", { error: error.message });
    this.#o.onChange(true);
    return true;
  }

  /** A song loaded. */
  success(): void {
    this.#failed.clear();
    if (!this.#failing) return;
    this.#failing = false;
    this.#o.log.info("songs from YouTube load again");
    this.#o.onChange(false);
  }
}
