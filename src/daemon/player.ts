import type { Database } from "bun:sqlite";
import type { Config } from "../core/config/schema.ts";
import type { Logger } from "../core/log.ts";
import { kvGet, kvSet } from "../db/repo/kv.ts";
import { getTracks, type TrackView } from "../db/repo/library.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type {
  Notifications,
  PlayerSnapshot,
  QueueView,
  RepeatMode,
  StreamInfoView,
} from "../ipc/protocol.ts";
import type { ParsedParams } from "../ipc/schema.ts";
import type { Playable } from "../providers/types.ts";
import { AUTOPLAY_SOURCE, Autoplay, type AutoplayOptions } from "./autoplay.ts";
import type { Catalog, Target } from "./catalog.ts";
import { SpotifyPlaybackError } from "./engine/spotify.ts";
import type { EngineEvent, EngineState, PlaybackEngine } from "./engine/types.ts";
import { Queue, type Rng } from "./queue.ts";
import { isOfflineError, type Network } from "./network.ts";
import { isProviderWide, type Resolution, type Resolver } from "./resolve.ts";
import { trackInfo, trackInfoMap } from "./trackinfo.ts";

/** Player controller (PLAN §8.2): queue navigation, engine lifecycle, persistence and state broadcasts. */

export type Emit = <T extends keyof Notifications>(topic: T, params: Notifications[T]) => void;

export interface PlayerOptions {
  db: Database;
  log: Logger;
  playback: Config["playback"];
  /** Creates (not starts) the engine; called on first playback. Throw RpcError when a dependency is missing. */
  engineFactory: () => PlaybackEngine;
  /** Turns queue items into something the engine can play (local file or stream). */
  resolver: Pick<
    Resolver,
    "resolve" | "prefetch" | "invalidate" | "stream" | "spotifyFailed" | "spotifyPlays"
  >;
  /** Expands play/queue targets (catalog ids and provider refs) into track ids. */
  catalog: Pick<Catalog, "expand">;
  emit: Emit;
  now?: () => number;
  rng?: Rng;
  /** Autoplay (PLAN §6.5) from YouTube Music radio; without it the queue just stops at its end. */
  autoplay?: Omit<AutoplayOptions, "db" | "log" | "onChange"> | null;
  /** Offline (PLAN §23), tracks without a local file are passed over and a stream that drops pauses. */
  network?: Pick<Network, "online" | "suspect"> | null;
}

/** Upcoming tracks whose streams get resolved ahead of time (PLAN §8.2). */
const PREFETCH = 2;

/** Preload the next item once less than this much of the current one remains (PLAN §8.2). */
const PRELOAD_WINDOW_MS = 30_000;
/** `prev` restarts the current track instead of going back when past this point. */
const PREV_RESTART_MS = 3000;
const SAVE_INTERVAL_MS = 5000;
/** A stream that ends this far before its duration may have lost the internet rather than reached its end. */
const EARLY_END_MS = 10_000;

const KV = {
  index: "player.index",
  position: "player.position_ms",
  volume: "player.volume",
  muted: "player.muted",
  repeat: "player.repeat",
  original: "queue.original",
} as const;

/** Identity of a playable for matching engine events (engines may hand back equal copies). */
function playableKey(p: Playable): string {
  return p.kind === "file"
    ? `file:${p.path}`
    : p.kind === "url"
      ? `url:${p.url}`
      : `connect:${p.uri}`;
}

function rpcError(e: unknown): RpcError {
  if (e instanceof RpcError) return e;
  if (e instanceof SpotifyPlaybackError)
    return new RpcError(RpcCode.PROVIDER_ERROR, e.message, { provider: "spotify" });
  return new RpcError(RpcCode.INTERNAL, e instanceof Error ? e.message : String(e));
}

export class Player {
  readonly #o: PlayerOptions;
  readonly #now: () => number;
  #queue: Queue;
  #engine: PlaybackEngine | null = null;
  #engineStarting: Promise<PlaybackEngine> | null = null;
  #engineState: EngineState | null = null;
  /** uid of the queue item loaded in the engine; null when nothing is loaded. */
  #loadedUid: number | null = null;
  /** How the loaded item resolved (what the engine got, from which source). */
  #loaded: Resolution | null = null;
  #preload: { uid: number; index: number; res: Resolution } | null = null;
  /** A preload is being resolved (resolution can take seconds for streams). */
  #preloading = false;
  /** Bumped by every load; a load whose resolution finishes after a newer one started gives way. */
  #loadSeq = 0;
  #loadPending = false;
  /** Queue uid whose stream was already re-resolved once after a load failure. */
  #retriedUid: number | null = null;
  /** Explicitly stopped (or reached the end): nothing plays until `play`. */
  #stopped = true;
  #positionMs = 0;
  #sampledAt = 0;
  #volume = 70;
  #muted = false;
  #saveTimer: ReturnType<typeof setInterval> | null = null;
  #dirty = false;
  /**
   * A match preview (match.preview) is playing in place of the loaded item. The queue, cursor and loaded item stay
   * as they were; the snapshot keeps reporting what to go back to.
   */
  #preview: {
    positionMs: number;
    status: PlayerSnapshot["status"];
    timer: ReturnType<typeof setTimeout> | undefined;
  } | null = null;
  readonly #autoplay: Autoplay | null;
  /** The user was told that tracks are passed over for lack of internet; once per outage. */
  #offlineToasted = false;

  constructor(opts: PlayerOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#queue = new Queue(opts.rng);
    this.#autoplay = opts.autoplay
      ? new Autoplay({
          ...opts.autoplay,
          db: opts.db,
          log: opts.log.child({ mod: "autoplay" }),
          onChange: () => this.#emitQueueChanged(),
        })
      : null;
  }

  // ── persistence ────────────────────────────────────────────────────────────

  #kvGet(key: string): string | null {
    return kvGet(this.#o.db, key);
  }

  /** Restore queue, cursor, position, volume and modes from the database. Playback stays paused (PLAN §8.2). */
  restore() {
    const rows = this.#o.db
      .query<{ track_id: number }, []>("SELECT track_id FROM queue ORDER BY position")
      .all();
    const repeat = this.#kvGet(KV.repeat);
    let original: number[] | null = null;
    try {
      const raw: unknown = JSON.parse(this.#kvGet(KV.original) ?? "null");
      if (Array.isArray(raw) && raw.every((x) => Number.isInteger(x))) original = raw;
    } catch {
      // Corrupt value: start unshuffled.
    }
    this.#queue = Queue.restore(
      {
        trackIds: rows.map((r) => r.track_id),
        index: Number(this.#kvGet(KV.index) ?? 0),
        original,
        repeat: repeat === "one" || repeat === "all" ? repeat : "off",
      },
      this.#o.rng,
    );
    this.#positionMs = Math.max(0, Number(this.#kvGet(KV.position) ?? 0)) || 0;
    const volume = Number(this.#kvGet(KV.volume) ?? 70);
    this.#volume = Number.isFinite(volume) ? Math.min(Math.max(volume, 0), 100) : 70;
    this.#muted = this.#kvGet(KV.muted) === "1";
    // A restored queue is "paused at the saved position", not stopped.
    this.#stopped = this.#queue.current === null;
    this.#sampledAt = this.#now();
  }

  save() {
    const db = this.#o.db;
    const s = this.#queue.serialize();
    const insert = db.query("INSERT INTO queue(position, track_id) VALUES (?, ?)");
    db.transaction(() => {
      db.run("DELETE FROM queue");
      s.trackIds.forEach((id, i) => insert.run(i, id));
      kvSet(db, KV.index, String(s.index));
      kvSet(db, KV.position, String(Math.round(this.positionMs())));
      kvSet(db, KV.volume, String(this.#volume));
      kvSet(db, KV.muted, this.#muted ? "1" : "0");
      kvSet(db, KV.repeat, this.#queue.repeat);
      kvSet(db, KV.original, JSON.stringify(s.original));
    })();
    this.#dirty = false;
  }

  /** Save every 5 s while something changed (position while playing, PLAN §8.2). */
  startAutosave() {
    this.#saveTimer ??= setInterval(() => {
      if (this.#dirty || this.status() === "playing") this.save();
    }, SAVE_INTERVAL_MS);
  }

  async shutdown() {
    clearTimeout(this.#preview?.timer);
    clearInterval(this.#saveTimer ?? undefined);
    this.#saveTimer = null;
    this.save();
    await this.#engine?.stop();
    this.#engine = null;
  }

  // ── engine ─────────────────────────────────────────────────────────────────

  async #ensureEngine(): Promise<PlaybackEngine> {
    if (this.#engine) return this.#engine;
    this.#engineStarting ??= (async () => {
      const engine = this.#o.engineFactory();
      engine.on((e) => this.#onEngine(e));
      try {
        await engine.start();
        await engine.setVolume(this.#volume);
        await engine.setMuted(this.#muted);
      } catch (e) {
        await engine.stop().catch(() => {});
        throw rpcError(e);
      }
      this.#engine = engine;
      this.#engineState = engine.state();
      return engine;
    })().finally(() => {
      this.#engineStarting = null;
    });
    return this.#engineStarting;
  }

  #onEngine(e: EngineEvent) {
    if (this.#preview) {
      // The engine plays the preview: nothing it reports is about the queue.
      if (e.type === "failed")
        this.#o.emit("toast", { level: "warn", text: `Couldn't play the preview: ${e.error}` });
      if (e.type === "ended" || e.type === "failed")
        void this.#endPreview().catch((err: Error) =>
          this.#o.log.error("ending the preview failed", { error: err.message }),
        );
      return;
    }
    switch (e.type) {
      case "state":
        this.#engineState = e.state;
        // While the cursor sits on an item still resolving, the engine still reports the previous one.
        if (this.#cursorOnLoaded()) {
          this.#positionMs = e.state.positionMs;
          this.#sampledAt = this.#now();
        }
        this.#emitState();
        break;
      case "position":
        if (!this.#cursorOnLoaded()) break;
        this.#positionMs = e.positionMs;
        this.#sampledAt = this.#now();
        this.#o.emit("player.position", {
          positionMs: e.positionMs,
          durationMs: this.#engineState?.durationMs ?? null,
          sampledAt: this.#sampledAt,
        });
        void this.#maybePreload();
        break;
      case "started":
        if (e.gapless && this.#preload) this.#adoptPreload();
        if (e.item.kind === "connect") this.#o.resolver.spotifyPlays();
        this.#emitTrack();
        this.#prefetch();
        void this.#maybePreload();
        break;
      case "failed":
        this.#onFailed(e.item, e.error, e.cause);
        break;
      case "ended": {
        // A load in progress already decided what plays next.
        if (this.#loadPending) break;
        const net = this.#o.network;
        const duration = this.#engineState?.durationMs ?? null;
        if (
          net &&
          this.#loaded?.item.kind === "url" &&
          duration !== null &&
          this.#positionMs < duration - EARLY_END_MS
        ) {
          // mpv ends a stream whose connection broke as if it were over.
          const seq = this.#loadSeq;
          const uid = this.#loadedUid;
          const at = this.#positionMs;
          void net
            .suspect(new Error("the stream ended early"))
            .then(async (online) => {
              if (seq !== this.#loadSeq) return;
              if (online) await this.#advance(true);
              else await this.#lostNetwork(uid, at);
            })
            .catch((err: Error) => this.#o.log.error("advance failed", { error: err.message }));
          break;
        }
        void this.#advance(true).catch((err: Error) =>
          this.#o.log.error("advance failed", { error: err.message }),
        );
        break;
      }
      case "crashed":
        this.#o.emit("toast", { level: "warn", text: `${this.#engineName()} crashed; restarting` });
        this.#o.log.warn("engine crashed", { error: e.error });
        break;
      case "recovered":
        this.#o.log.info("engine recovered");
        this.#emitState();
        break;
    }
  }

  /** mpv moved on to the preloaded item by itself: it is now the loaded one. */
  #adoptPreload() {
    const pre = this.#preload!;
    this.#queue.jump(pre.index);
    this.#loadedUid = pre.uid;
    this.#loaded = pre.res;
    this.#preload = null;
    this.#positionMs = 0;
    this.#sampledAt = this.#now();
    this.#dirty = true;
  }

  #trackTitle(trackId: number | undefined): string {
    const t = trackId === undefined ? undefined : getTracks(this.#o.db, [trackId])[0];
    return t ? `"${t.title}"` : "track";
  }

  #engineName(): string {
    const kind = this.#engine?.kind ?? "mpv";
    return kind === "spotify-connect" ? "Spotify" : kind;
  }

  #onFailed(item: Playable, error: string, cause?: Error) {
    const key = playableKey(item);
    const isCurrent = this.#loaded !== null && playableKey(this.#loaded.item) === key;
    const pre = this.#preload;
    const isPreload = !isCurrent && pre !== null && playableKey(pre.res.item) === key;
    const net = this.#o.network;
    if (!net || item.kind === "file" || !(isCurrent || isPreload)) {
      this.#failed(item, error, cause, isCurrent);
      return;
    }
    // A stream that fails may be the internet going away: ask before holding it against the track or its source.
    const seq = this.#loadSeq;
    const uid = this.#loadedUid;
    const at = this.#positionMs;
    void net
      .suspect(cause ?? new Error(error))
      .then(async (online) => {
        // A newer load replaced what failed.
        if (seq !== this.#loadSeq) return;
        if (online) this.#failed(item, error, cause, isCurrent);
        else if (isCurrent) await this.#lostNetwork(uid, at);
        // The current item still plays from its buffer; what follows is decided when it ends.
        else await this.#dropPreload();
      })
      .catch((e: unknown) =>
        this.#o.log.error("handling a failed stream failed", { error: String(e) }),
      );
  }

  /** `wasCurrent`: the item was the loaded one when it failed (the engine may have moved on to the preload since). */
  #failed(item: Playable, error: string, cause: Error | undefined, wasCurrent: boolean) {
    const key = playableKey(item);
    const pre = this.#preload;
    const isCurrent = this.#loaded !== null && playableKey(this.#loaded.item) === key;
    const isPreload = !isCurrent && pre !== null && playableKey(pre.res.item) === key;
    const trackId = isPreload
      ? this.#queue.items[pre.index]?.trackId
      : isCurrent
        ? this.#queue.current?.trackId
        : undefined;
    this.#o.log.warn("playback failed", { item: item.kind, track: trackId, error });
    if (wasCurrent && !isCurrent && !isPreload) {
      // The engine went on to the preload by itself meanwhile.
      this.#o.emit("toast", { level: "warn", text: "Couldn't play the track — skipped" });
      return;
    }
    // Expired or rejected stream URLs (HTTP 403): never reuse them.
    if (item.kind === "url" && trackId !== undefined) this.#o.resolver.invalidate(trackId);

    if (item.kind === "connect" && trackId !== undefined && (isCurrent || isPreload)) {
      // The track isn't the problem: it goes on from the next source where Spotify left it.
      this.#o.resolver.spotifyFailed(trackId, cause ?? error);
      const at = isCurrent
        ? { startMs: this.positionMs(), paused: this.status() === "paused" }
        : {};
      if (isPreload) this.#adoptPreload();
      void this.#loadCurrent({ paused: false, ...at })
        .then((errors) => this.#reportSkips(errors))
        .catch((e: unknown) =>
          this.#o.log.error("switching to another source failed", { error: String(e) }),
        );
      return;
    }

    if (isPreload) {
      // The engine moves on to a preload by itself; when the preload is what failed, it becomes current so the
      // following `ended` continues after it instead of retrying it.
      this.#o.emit("toast", {
        level: "warn",
        text: `Couldn't play ${this.#trackTitle(trackId)} — skipped`,
      });
      this.#adoptPreload();
      return;
    }
    if (!isCurrent) return;
    const uid = this.#loadedUid;
    if (item.kind === "url" && !pre && uid !== null && this.#retriedUid !== uid) {
      // One fresh resolve per item: the URL may simply have expired (PLAN §8.2).
      this.#retriedUid = uid;
      this.#o.log.info("re-resolving the stream after a load failure", { track: trackId });
      void this.#loadCurrent({
        startMs: this.#positionMs,
        paused: this.status() === "paused",
        fresh: true,
      })
        .then((errors) => this.#reportSkips(errors))
        .catch((e: unknown) => this.#o.log.error("reload failed", { error: String(e) }));
      return;
    }
    this.#o.emit("toast", {
      level: "warn",
      text: `Couldn't play ${this.#trackTitle(trackId)} — skipped`,
    });
    this.#loaded = null;
    // With a preload the engine starts it by itself; otherwise it's idle and the queue moves on here.
    if (!pre) {
      void this.#advance(true).catch((err: Error) =>
        this.#o.log.error("advance failed", { error: err.message }),
      );
    }
  }

  /** Spotify couldn't play: held against it unless the internet is what's gone. */
  async #spotifyFailed(trackId: number, e: unknown) {
    const net = this.#o.network;
    const maybeNetwork = !(e instanceof SpotifyPlaybackError) || e.reason === "unavailable";
    if (net && maybeNetwork && !(await net.suspect(e))) return;
    this.#o.resolver.spotifyFailed(trackId, e);
  }

  /** The internet went away under the loaded item: it stays current, paused where it stopped, until `play`. */
  async #lostNetwork(uid: number | null, positionMs: number) {
    const index = this.#queue.items.findIndex((x) => x.uid === uid);
    if (index < 0) return;
    this.#o.log.info("the stream stopped for lack of internet; pausing", { positionMs });
    await this.#park(index, positionMs);
    this.#o.emit("toast", { level: "warn", text: "Lost the internet connection: paused" });
  }

  /** Unload and point at `index` paused at `positionMs`, so `play` continues there. */
  async #park(index: number, positionMs: number) {
    await this.#dropPreload();
    if (this.#engine && this.#loadedUid !== null) await this.#engine.unload();
    this.#queue.jump(index);
    this.#loadedUid = null;
    this.#loaded = null;
    this.#stopped = false;
    this.#positionMs = positionMs;
    this.#sampledAt = this.#now();
    this.#dirty = true;
    this.#emitTrack();
  }

  #reportSkips(errors: RpcError[]) {
    for (const e of errors) this.#o.log.warn("track skipped", { error: e.message });
  }

  /** Warm the stream cache for the next items (PLAN §8.2 prefetch). */
  #prefetch() {
    const i = this.#queue.index;
    if (i < 0) return;
    const ids = this.#queue.items.slice(i + 1, i + 1 + PREFETCH).map((x) => x.trackId);
    if (ids.length > 0) this.#o.resolver.prefetch(ids);
  }

  /**
   * Load the queue's current item. Unplayable items are skipped (with a toast) until one works. Returns why items
   * were skipped; a load superseded by a newer one returns early without touching the engine.
   */
  async #loadCurrent(opts: {
    startMs?: number;
    paused?: boolean;
    fresh?: boolean;
  }): Promise<RpcError[]> {
    const seq = ++this.#loadSeq;
    // Where to stay when nothing plays for lack of internet.
    const start = { index: this.#queue.index, ms: opts.startMs ?? 0 };
    // The cursor already moved: report the new item from its start position while its source resolves.
    this.#positionMs = opts.startMs ?? 0;
    this.#sampledAt = this.#now();
    if (this.#o.network?.online) this.#offlineToasted = false;
    const engine = await this.#ensureEngine();
    await this.#dropPreload();
    const errors: RpcError[] = [];
    /** Items passed over because they need the internet. */
    let offline = 0;
    this.#loadPending = true;
    try {
      for (let tries = this.#queue.items.length; tries > 0; tries--) {
        const cur = this.#queue.current;
        if (!cur) break;
        let res: Resolution | null = null;
        let error: RpcError | null = null;
        try {
          res = await this.#o.resolver.resolve(cur.trackId, { fresh: opts.fresh ?? false });
        } catch (e) {
          error = rpcError(e);
          errors.push(error);
        }
        if (seq !== this.#loadSeq) return errors;
        if (error && isOfflineError(error)) offline++;
        else if (error && isProviderWide(error)) {
          // Skipping would fail the same way for every track (and keep hammering the provider): stop here, with
          // the cursor still on this item so `play` retries it.
          this.#o.emit("toast", { level: "error", text: `Can't play: ${error.message}` });
          await this.#stopEngine();
          return errors;
        }
        if (res) {
          // Set before loading: the engine emits `started` while `load` runs, and its handlers need the new item.
          const previous = { uid: this.#loadedUid, loaded: this.#loaded };
          this.#loadedUid = cur.uid;
          this.#loaded = res;
          if (this.#retriedUid !== cur.uid) this.#retriedUid = null;
          this.#stopped = false;
          this.#positionMs = opts.startMs ?? 0;
          this.#sampledAt = this.#now();
          this.#dirty = true;
          // Until the engine reports the new item's duration, the catalog's stands in (not the previous item's).
          if (this.#engineState) this.#engineState = { ...this.#engineState, durationMs: null };
          try {
            await engine.load(res.item, {
              ...(opts.startMs !== undefined ? { startMs: opts.startMs } : {}),
              ...(opts.paused !== undefined ? { paused: opts.paused } : {}),
            });
            // Another engine may have taken over; one whose own state didn't change reports nothing.
            if (seq === this.#loadSeq && this.#engineState) {
              const { paused, deviceVolume } = engine.state();
              const { deviceVolume: _, ...rest } = this.#engineState;
              this.#engineState = {
                ...rest,
                paused,
                ...(deviceVolume !== undefined ? { deviceVolume } : {}),
              };
            }
            if (offline > 0 && !this.#offlineToasted) {
              this.#offlineToasted = true;
              this.#o.emit("toast", {
                level: "warn",
                text: `No internet connection: playing local files only (${offline} track${offline === 1 ? "" : "s"} skipped)`,
              });
            }
          } catch (e) {
            this.#loadedUid = previous.uid;
            this.#loaded = previous.loaded;
            if (res.item.kind !== "connect" || seq !== this.#loadSeq) throw e;
            // Same track again: the resolver now gives the source after Spotify (or finds the outage).
            await this.#spotifyFailed(cur.trackId, e);
            tries++;
            continue;
          }
          return errors;
        }
        if (!error || !isOfflineError(error))
          this.#o.emit("toast", {
            level: "warn",
            text: `Couldn't play ${this.#trackTitle(cur.trackId)} — skipped (${errors.at(-1)?.message})`,
          });
        const next = this.#queue.peekNext(false);
        if (next === null || next === this.#queue.index) break;
        this.#queue.jump(next);
      }
      if (offline > 0) {
        // Back online, `play` continues where this load started.
        await this.#park(start.index, start.ms);
        this.#o.emit("toast", {
          level: "warn",
          text: "No internet connection: nothing to play offline",
        });
        return errors;
      }
      await this.#stopEngine();
      return errors;
    } finally {
      if (seq === this.#loadSeq) this.#loadPending = false;
    }
  }

  async #stopEngine() {
    await this.#dropPreload();
    if (this.#engine && this.#loadedUid !== null) await this.#engine.unload();
    this.#loadedUid = null;
    this.#loaded = null;
    this.#stopped = true;
    this.#positionMs = 0;
    this.#sampledAt = this.#now();
    this.#dirty = true;
    this.#emitTrack();
  }

  async #dropPreload() {
    if (!this.#preload) return;
    this.#preload = null;
    await this.#engine?.clearPreload();
  }

  async #maybePreload() {
    const engine = this.#engine;
    const st = this.#engineState;
    if (!engine || !st || this.#preload || this.#preloading || this.#loadedUid === null) return;
    // The engine is playing a match preview; the preload is set up once the loaded item is back.
    if (this.#preview) return;
    if (!this.#o.playback.gapless) return;
    // "Next" is relative to the cursor: while the cursor sits on an item not loaded yet, the preload would be wrong.
    if (this.#queue.current?.uid !== this.#loadedUid) return;
    // mpv reports the duration only after the file opened; the catalog duration covers the gap.
    const duration = st.durationMs ?? this.#currentTrack()?.durationMs ?? null;
    if (duration === null || duration - this.#positionMs > PRELOAD_WINDOW_MS) return;
    const next = this.#queue.peekNext(true);
    if (next === null) return;
    const item = this.#queue.items[next]!;
    const loadedUid = this.#loadedUid;
    this.#preloading = true;
    let res: Resolution;
    try {
      res = await this.#o.resolver.resolve(item.trackId);
    } catch (e) {
      // It gets another chance (and a toast) when the queue reaches it.
      this.#o.log.debug("preload resolve failed", { track: item.trackId, error: String(e) });
      return;
    } finally {
      this.#preloading = false;
    }
    // Anything may have moved while the stream resolved.
    if (
      this.#engine !== engine ||
      this.#preload ||
      this.#loadedUid !== loadedUid ||
      this.#queue.items[next]?.uid !== item.uid ||
      this.#queue.peekNext(true) !== next
    )
      return;
    this.#preload = { uid: item.uid, index: next, res };
    await engine.preload(res.item);
  }

  /** Move to the next item (auto = the previous one ended) and load it; stop at the end of the queue. */
  async #advance(auto: boolean): Promise<RpcError[]> {
    const next = this.#queue.peekNext(auto);
    if (next === null) {
      if (await this.#appendAutoplay())
        return this.#loadCurrent({ paused: auto ? false : this.status() === "paused" });
      await this.#stopEngine();
      return [];
    }
    this.#queue.jump(next);
    return this.#loadCurrent({ paused: auto ? false : this.status() === "paused" });
  }

  /** The catalog merged track `from` into `to`: follow it in the queue (PLAN §7.1 manual corrections). */
  retargetTrack(from: number, to: number) {
    const playing = this.#queue.current?.trackId === from;
    if (this.#queue.retarget(from, to) === 0) return;
    // The database rows moved with the merge already; save now so the stale in-memory ids never land there again.
    this.save();
    this.#o.emit("queue.changed", { length: this.#queue.items.length, index: this.#queue.index });
    if (playing) this.#emitTrack();
  }

  /** A queue edit may change what follows the current item: forget the preload so it's recomputed. */
  async #queueEdited() {
    this.#dirty = true;
    await this.#dropPreload();
    this.#emitQueueChanged();
    this.#updateAutoplay();
    void this.#maybePreload();
  }

  #emitQueueChanged() {
    this.#o.emit("queue.changed", { length: this.#queue.items.length, index: this.#queue.index });
  }

  // ── autoplay ───────────────────────────────────────────────────────────────

  #updateAutoplay() {
    this.#autoplay?.update({
      items: this.#queue.items,
      index: this.#queue.index,
      repeat: this.#queue.repeat,
    });
  }

  /** `playback.autoplay` changed at runtime: compute or drop suggestions now rather than at the next track. */
  refreshAutoplay() {
    this.#updateAutoplay();
  }

  /**
   * The queue ran out (repeat off): append the autoplay suggestions as one undoable edit and point at the first.
   * False when there are none (autoplay off, or the radio failed): playback then stops as usual.
   */
  async #appendAutoplay(): Promise<boolean> {
    const ap = this.#autoplay;
    if (!ap?.enabled || this.#queue.repeat !== "off") return false;
    const ids = ap.take(new Set(this.#queue.items.map((x) => x.trackId)));
    if (ids.length === 0) return false;
    this.#queue.jump(this.#queue.insert(ids, "end"));
    this.#o.emit("toast", {
      level: "info",
      text: `Autoplay: added ${ids.length} track${ids.length === 1 ? "" : "s"} from ${AUTOPLAY_SOURCE}`,
    });
    await this.#queueEdited();
    return true;
  }

  // ── snapshots ──────────────────────────────────────────────────────────────

  positionMs(): number {
    if (this.#preview) return this.#preview.positionMs;
    return this.status() === "playing"
      ? this.#positionMs + (this.#now() - this.#sampledAt)
      : this.#positionMs;
  }

  status(): PlayerSnapshot["status"] {
    if (this.#preview) return this.#preview.status;
    if (this.#stopped || this.#queue.current === null) return "stopped";
    if (this.#loadedUid === null) return "paused";
    return this.#engineState?.paused ? "paused" : "playing";
  }

  #currentTrack(): TrackView | null {
    const cur = this.#queue.current;
    return cur ? (getTracks(this.#o.db, [cur.trackId])[0] ?? null) : null;
  }

  #cursorOnLoaded(): boolean {
    return this.#loadedUid !== null && this.#queue.current?.uid === this.#loadedUid;
  }

  /** How the current item plays, when it is the one loaded. */
  #currentResolution(): Resolution | null {
    return this.#cursorOnLoaded() ? this.#loaded : null;
  }

  /** Codec and bitrate of what's loaded for the current item. */
  #streamInfo(track: TrackView | null): StreamInfoView | null {
    const res = this.#currentResolution();
    if (!res) return null;
    if (res.item.kind === "file")
      return {
        codec: track?.format ?? null,
        bitrateKbps: track?.bitrate ? Math.round(track.bitrate / 1000) : null,
      };
    if (res.item.kind === "url")
      return {
        codec: res.item.format?.codec ?? null,
        bitrateKbps: res.item.format?.bitrateKbps ?? null,
      };
    return { codec: null, bitrateKbps: null };
  }

  snapshot(): PlayerSnapshot {
    const track = this.#currentTrack();
    return {
      status: this.status(),
      track: track && trackInfo(this.#o.db, track, this.#currentResolution()),
      positionMs: Math.round(this.#positionMs),
      durationMs: this.#cursorOnLoaded()
        ? (this.#engineState?.durationMs ?? track?.durationMs ?? null)
        : (track?.durationMs ?? null),
      volume: this.#shownVolume(),
      muted: this.#muted,
      shuffle: this.#queue.shuffle,
      repeat: this.#queue.repeat,
      index: this.#queue.index,
      queueLength: this.#queue.items.length,
      engine: this.#engine?.kind ?? "mpv",
      sampledAt: this.#sampledAt,
      stream: this.#streamInfo(track),
    };
  }

  #emitState() {
    this.#o.emit("player.state", this.snapshot());
  }

  #emitTrack() {
    // The cursor moved (or playback stopped): the queue may be about to run out.
    this.#updateAutoplay();
    const t = this.#currentTrack();
    this.#o.emit("track.changed", {
      track: t && trackInfo(this.#o.db, t, this.#currentResolution()),
      index: this.#queue.index,
    });
    this.#emitState();
  }

  queueView(): QueueView {
    const items = this.#queue.items;
    const suggested = this.#autoplay?.items ?? [];
    const tracks = trackInfoMap(this.#o.db, [...items.map((x) => x.trackId), ...suggested]);
    return {
      index: this.#queue.index,
      items: items.flatMap((x, index) => {
        const track = tracks.get(x.trackId);
        return track ? [{ index, track }] : [];
      }),
      canUndo: this.#queue.canUndo,
      canRedo: this.#queue.canRedo,
      autoplay: {
        enabled: this.#autoplay?.enabled ?? false,
        source: suggested.length > 0 ? AUTOPLAY_SOURCE : null,
        items: suggested.flatMap((id, index) => {
          const track = tracks.get(id);
          return track ? [{ index, track }] : [];
        }),
      },
    };
  }

  // ── commands ───────────────────────────────────────────────────────────────

  async #expand(target: Target | undefined, trackIds: number[] | undefined): Promise<number[]> {
    if (trackIds) {
      const known = new Set(getTracks(this.#o.db, trackIds).map((t) => t.id));
      const unknown = trackIds.find((id) => !known.has(id));
      if (unknown !== undefined)
        throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${unknown}`);
      return trackIds;
    }
    return target ? this.#o.catalog.expand(target) : [];
  }

  /** After an explicit play: nothing could be loaded → the caller learns why instead of a silent stop. */
  #throwIfNothingPlays(errors: RpcError[]) {
    const first = errors[0];
    if (first && this.#loadedUid === null && !this.#loadPending) throw first;
    this.#reportSkips(errors);
  }

  async play(p: ParsedParams<"player.play">): Promise<PlayerSnapshot> {
    const ids = await this.#expand(p.target, p.trackIds);
    await this.#endPreview();
    if (ids.length > 0) {
      if (p.shuffle !== undefined) this.#queue.setShuffle(p.shuffle);
      this.#queue.replace(ids, p.startIndex ?? 0);
      await this.#queueEdited();
      this.#throwIfNothingPlays(await this.#loadCurrent({ startMs: p.atMs ?? 0, paused: false }));
      return this.snapshot();
    }
    if (this.#queue.current === null) throw new RpcError(RpcCode.NOT_FOUND, "the queue is empty");
    if (p.index !== undefined) {
      if (p.index >= this.#queue.items.length)
        throw new RpcError(
          RpcCode.INVALID_PARAMS,
          `the queue has ${this.#queue.items.length} items`,
        );
      this.#queue.jump(p.index);
      this.#throwIfNothingPlays(await this.#loadCurrent({ startMs: p.atMs ?? 0, paused: false }));
      return this.snapshot();
    }
    if (p.shuffle !== undefined) {
      this.#queue.setShuffle(p.shuffle);
      await this.#queueEdited();
    }
    if (this.#loadedUid === null || this.#stopped) {
      this.#throwIfNothingPlays(
        await this.#loadCurrent({
          startMs: p.atMs ?? (this.#stopped ? 0 : this.#positionMs),
          paused: false,
        }),
      );
    } else {
      if (p.atMs !== undefined) await this.#command((e) => e.seek(p.atMs!));
      try {
        await this.#engine!.play();
      } catch (e) {
        const current = this.#queue.current;
        if (this.#loaded?.item.kind !== "connect" || !current) throw rpcError(e);
        // The device is gone since: go on from the next source.
        await this.#spotifyFailed(current.trackId, e);
        this.#throwIfNothingPlays(
          await this.#loadCurrent({ startMs: this.positionMs(), paused: false }),
        );
      }
    }
    return this.snapshot();
  }

  async pause(): Promise<PlayerSnapshot> {
    await this.#endPreview();
    if (this.#loadedUid !== null) await this.#command((e) => e.pause());
    return this.snapshot();
  }

  async toggle(): Promise<PlayerSnapshot> {
    return this.status() === "playing" ? this.pause() : this.play({});
  }

  async stop(): Promise<PlayerSnapshot> {
    await this.#endPreview();
    await this.#stopEngine();
    return this.snapshot();
  }

  async next(): Promise<PlayerSnapshot> {
    if (this.#queue.current === null) throw new RpcError(RpcCode.NOT_FOUND, "the queue is empty");
    await this.#endPreview();
    this.#throwIfNothingPlays(await this.#advance(false));
    return this.snapshot();
  }

  async prev(): Promise<PlayerSnapshot> {
    if (this.#queue.current === null) throw new RpcError(RpcCode.NOT_FOUND, "the queue is empty");
    await this.#endPreview();
    const prev = this.#queue.peekPrev();
    if (this.positionMs() > PREV_RESTART_MS || prev === null) return this.seek({ ms: 0 });
    this.#queue.jump(prev);
    this.#throwIfNothingPlays(await this.#loadCurrent({ paused: this.status() === "paused" }));
    return this.snapshot();
  }

  async seek(p: ParsedParams<"player.seek">): Promise<PlayerSnapshot> {
    await this.#endPreview();
    const duration = this.snapshot().durationMs;
    let ms: number;
    if ("ms" in p) ms = p.ms;
    else if ("deltaMs" in p) ms = this.positionMs() + p.deltaMs;
    else if (duration !== null) ms = p.fraction * duration;
    else throw new RpcError(RpcCode.UNSUPPORTED, "the current track has no known duration");
    ms = Math.max(0, duration !== null ? Math.min(ms, duration) : ms);
    if (this.#loadedUid !== null) await this.#command((e) => e.seek(ms));
    this.#positionMs = ms;
    this.#sampledAt = this.#now();
    this.#dirty = true;
    this.#emitState();
    return this.snapshot();
  }

  async volume(p: ParsedParams<"player.volume">): Promise<PlayerSnapshot> {
    // "Louder" while muted asks for sound. First, because a Connect device gets its old volume back.
    if (this.#muted && "delta" in p && p.delta > 0) await this.mute({ on: false });
    const value = Math.round(
      Math.min(Math.max("value" in p ? p.value : this.#shownVolume() + p.delta, 0), 100),
    );
    const device = this.#engineState?.deviceVolume;
    if (device === null)
      throw new RpcError(RpcCode.UNSUPPORTED, "this Spotify device has no remote volume");
    // On a Connect device it's the device's volume that changes; wv's own waits for mpv.
    if (device === undefined) this.#volume = value;
    await this.#command((e) => e.setVolume(value));
    this.#dirty = true;
    this.#emitState();
    return this.snapshot();
  }

  async mute(p: ParsedParams<"player.mute">): Promise<PlayerSnapshot> {
    this.#muted = p.on ?? !this.#muted;
    await this.#command((e) => e.setMuted(this.#muted));
    this.#dirty = true;
    this.#emitState();
    return this.snapshot();
  }

  /** The volume clients see: the Connect device's while one plays, else wv's. */
  #shownVolume(): number {
    return this.#engineState?.deviceVolume ?? this.#volume;
  }

  async #command(run: (e: PlaybackEngine) => Promise<void>): Promise<void> {
    if (!this.#engine) return;
    try {
      await run(this.#engine);
    } catch (e) {
      throw rpcError(e);
    }
  }

  /**
   * The Spotify source was reconfigured. A track playing on it moves to what the settings say now, at its position;
   * anything else keeps playing and the change counts from the next track.
   */
  async sourcesChanged(): Promise<void> {
    if (this.#loaded?.item.kind === "connect" && this.#loadedUid !== null) {
      this.#reportSkips(
        await this.#loadCurrent({
          startMs: this.positionMs(),
          paused: this.status() === "paused",
        }),
      );
      return;
    }
    await this.#dropPreload();
    void this.#maybePreload();
  }

  async shuffle(p: ParsedParams<"player.shuffle">): Promise<PlayerSnapshot> {
    this.#queue.setShuffle(p.on ?? !this.#queue.shuffle);
    await this.#queueEdited();
    this.#emitState();
    return this.snapshot();
  }

  async repeat(p: ParsedParams<"player.repeat">): Promise<PlayerSnapshot> {
    const order: RepeatMode[] = ["off", "all", "one"];
    const mode = p.mode ?? "cycle";
    this.#queue.repeat =
      mode === "cycle" ? order[(order.indexOf(this.#queue.repeat) + 1) % order.length]! : mode;
    await this.#queueEdited();
    this.#emitState();
    return this.snapshot();
  }

  async queueAdd(p: ParsedParams<"queue.add">): Promise<QueueView> {
    const ids = await this.#expand(p.target, p.trackIds);
    if (ids.length === 0)
      throw new RpcError(RpcCode.INVALID_PARAMS, "nothing to add: pass target or trackIds");
    const wasEmpty = this.#queue.current === null;
    this.#queue.insert(ids, p.position);
    if (wasEmpty) this.#stopped = true;
    await this.#queueEdited();
    this.#emitState();
    return this.queueView();
  }

  async queueRemove(p: ParsedParams<"queue.remove">): Promise<QueueView> {
    await this.#endPreview();
    const { removedCurrent } = this.#queue.remove(p.indices);
    await this.#queueEdited();
    if (removedCurrent && this.#loadedUid !== null) {
      if (this.#queue.current) await this.#loadCurrent({ paused: this.status() === "paused" });
      else await this.#stopEngine();
    } else if (this.#queue.current === null) {
      await this.#stopEngine();
    }
    this.#emitState();
    return this.queueView();
  }

  async queueMove(p: ParsedParams<"queue.move">): Promise<QueueView> {
    this.#queue.move(p.from, p.to);
    await this.#queueEdited();
    this.#emitState();
    return this.queueView();
  }

  async queueClear(): Promise<QueueView> {
    await this.#endPreview();
    this.#queue.clear();
    await this.#queueEdited();
    await this.#stopEngine();
    return this.queueView();
  }

  async queueUndo(redo: boolean): Promise<QueueView> {
    await this.#endPreview();
    const loaded = this.#queue.current?.uid;
    if (!(redo ? this.#queue.redo() : this.#queue.undo())) return this.queueView();
    await this.#queueEdited();
    // Undo can bring back a different current item (e.g. undoing a `play`).
    if (this.#loadedUid !== null && this.#queue.current?.uid !== loaded) {
      if (this.#queue.current) await this.#loadCurrent({ paused: this.status() === "paused" });
      else await this.#stopEngine();
    }
    this.#emitState();
    return this.queueView();
  }

  // ── match preview ──────────────────────────────────────────────────────────

  /**
   * Play `seconds` of a YouTube video (fix-match dialog), then go back to the loaded item at its position, paused if
   * it was. The queue is untouched; a second preview replaces the first and still returns to the original item.
   */
  async preview(videoId: string, seconds: number): Promise<void> {
    const item = await this.#o.resolver.stream(videoId);
    const engine = await this.#ensureEngine();
    const prev = this.#preview;
    clearTimeout(prev?.timer);
    this.#preview = {
      positionMs: prev?.positionMs ?? this.positionMs(),
      status: prev?.status ?? this.status(),
      timer: undefined,
    };
    await this.#dropPreload();
    try {
      await engine.load(item, { paused: false });
    } catch (e) {
      await this.#endPreview();
      throw rpcError(e);
    }
    const current = this.#preview;
    if (current)
      current.timer = setTimeout(
        () =>
          void this.#endPreview().catch((err: Error) =>
            this.#o.log.error("ending the preview failed", { error: err.message }),
          ),
        seconds * 1000,
      );
  }

  /** Stop a running preview and put back what played before it. */
  async #endPreview(): Promise<void> {
    const p = this.#preview;
    if (!p) return;
    clearTimeout(p.timer);
    this.#preview = null;
    const engine = this.#engine;
    if (!engine) return;
    if (this.#loadedUid !== null && this.#loaded) {
      await engine.load(this.#loaded.item, {
        startMs: p.positionMs,
        paused: p.status !== "playing",
      });
    } else {
      await engine.unload();
    }
    this.#positionMs = p.positionMs;
    this.#sampledAt = this.#now();
    this.#emitState();
  }
}
