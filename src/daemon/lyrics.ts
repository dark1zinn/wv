import type { Database } from "bun:sqlite";
import type { Logger } from "../core/log.ts";
import { parseLrc } from "../core/lyrics/lrc.ts";
import { type FoundLyrics, fetchLyrics, LRCLIB_USER_AGENT } from "../core/lyrics/lrclib.ts";
import { getTracks, type TrackView } from "../db/repo/library.ts";
import {
  getLyrics,
  type LyricsRow,
  lyricsStale,
  putLyrics,
  setLyricsOffset,
} from "../db/repo/lyrics.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { LyricsView } from "../ipc/protocol.ts";

/** lyrics.get / lyrics.offset (PLAN §21): the cache in the `lyrics` table, filled from LRCLIB on demand. */

export interface LyricsServiceOptions {
  db: Database;
  log: Logger;
  now?: () => number;
  /** Injected for tests. */
  fetchLyrics?: typeof fetchLyrics;
}

export function lyricsView(trackId: number, row: LyricsRow | null): LyricsView {
  const lines = row?.synced ? parseLrc(row.synced) : [];
  return {
    trackId,
    // A synced text with no timestamp in it is no use as synced lyrics; `plain` still has the words.
    lines: lines.length > 0 ? lines : null,
    plain: row?.plain ?? null,
    instrumental: row !== null && row.source !== null && row.synced === null && row.plain === null,
    source: row?.source === "lrclib" ? "lrclib" : null,
    offsetMs: row?.offsetMs ?? 0,
  };
}

export class LyricsService {
  readonly #o: LyricsServiceOptions;
  readonly #now: () => number;
  /** One LRCLIB lookup per track at a time (the TUI may ask again while the first is out). */
  readonly #inflight = new Map<number, Promise<LyricsView>>();

  constructor(opts: LyricsServiceOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
  }

  #track(trackId: number): TrackView {
    const t = getTracks(this.#o.db, [trackId])[0];
    if (!t) throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${trackId}`);
    return t;
  }

  /** Cached lyrics, else looked up on LRCLIB and cached (misses too). A lookup failure caches nothing. */
  get(trackId: number): Promise<LyricsView> {
    const t = this.#track(trackId);
    const row = getLyrics(this.#o.db, trackId);
    if (!lyricsStale(row, this.#now())) return Promise.resolve(lyricsView(trackId, row));
    let p = this.#inflight.get(trackId);
    if (!p) {
      p = this.#fetch(t).finally(() => this.#inflight.delete(trackId));
      this.#inflight.set(trackId, p);
    }
    return p;
  }

  async #fetch(t: TrackView): Promise<LyricsView> {
    const { db, log } = this.#o;
    let found: FoundLyrics | null;
    try {
      found = await (this.#o.fetchLyrics ?? fetchLyrics)(
        { title: t.title, artist: t.artists[0] ?? "", album: t.album, durationMs: t.durationMs },
        { userAgent: LRCLIB_USER_AGENT },
      );
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log.debug("lyrics lookup failed", { track: t.id, error: message });
      throw new RpcError(RpcCode.PROVIDER_ERROR, `couldn't reach LRCLIB for lyrics: ${message}`, {
        provider: "lrclib",
      });
    }
    putLyrics(db, t.id, found, this.#now());
    return lyricsView(t.id, getLyrics(db, t.id));
  }

  /** Store the track's offset and return what's cached (no lookup). */
  setOffset(trackId: number, ms: number): LyricsView {
    this.#track(trackId);
    setLyricsOffset(this.#o.db, trackId, ms);
    return lyricsView(trackId, getLyrics(this.#o.db, trackId));
  }
}
