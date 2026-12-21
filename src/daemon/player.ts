import type { Database } from "bun:sqlite";
import type { Config } from "../core/config/schema.ts";
import type { Logger } from "../core/log.ts";
import { albumTrackIds, artistTrackIds, getTracks, type TrackView } from "../db/repo/library.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type {
  Notifications,
  PlayerSnapshot,
  QueueView,
  RepeatMode,
  TrackInfo,
} from "../ipc/protocol.ts";
import type { HitKind, ParsedParams } from "../ipc/schema.ts";
import type { Playable } from "../providers/types.ts";
import type { EngineEvent, EngineState, PlaybackEngine } from "./engine/types.ts";
import { Queue, type Rng } from "./queue.ts";

/** Player controller (PLAN §8.2): queue navigation, engine lifecycle, persistence and state broadcasts. */

export type Emit = <T extends keyof Notifications>(topic: T, params: Notifications[T]) => void;

export interface PlayerOptions {
  db: Database;
  log: Logger;
  playback: Config["playback"];
  /** Creates (not starts) the engine; called on first playback. Throw RpcError when a dependency is missing. */
  engineFactory: () => PlaybackEngine;
  emit: Emit;
  now?: () => number;
  rng?: Rng;
}

/** Preload the next item once less than this much of the current one remains (PLAN §8.2). */
const PRELOAD_WINDOW_MS = 30_000;
/** `prev` restarts the current track instead of going back when past this point. */
const PREV_RESTART_MS = 3000;
const SAVE_INTERVAL_MS = 5000;

const KV = {
  index: "player.index",
  position: "player.position_ms",
  volume: "player.volume",
  muted: "player.muted",
  repeat: "player.repeat",
  original: "queue.original",
} as const;

/** User volume 0–100 → engine volume with a perceptual curve (PLAN §8.2). */
export function perceptualVolume(user: number): number {
  return Math.round(100 * (Math.min(Math.max(user, 0), 100) / 100) ** 1.6 * 100) / 100;
}

export function trackInfo(t: TrackView): TrackInfo {
  return {
    id: t.id,
    title: t.title,
    artists: t.artists,
    album: t.album,
    year: t.year,
    durationMs: t.durationMs,
    source: "local",
    path: t.path,
  };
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
  #preload: { uid: number; index: number } | null = null;
  /** Explicitly stopped (or reached the end): nothing plays until `play`. */
  #stopped = true;
  #positionMs = 0;
  #sampledAt = 0;
  #volume = 70;
  #muted = false;
  #saveTimer: ReturnType<typeof setInterval> | null = null;
  #dirty = false;

  constructor(opts: PlayerOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#queue = new Queue(opts.rng);
  }

  // ── persistence ────────────────────────────────────────────────────────────

  #kvGet(key: string): string | null {
    return (
      this.#o.db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key)
        ?.value ?? null
    );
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
    const put = db.query(
      "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    const insert = db.query("INSERT INTO queue(position, track_id) VALUES (?, ?)");
    db.transaction(() => {
      db.run("DELETE FROM queue");
      s.trackIds.forEach((id, i) => insert.run(i, id));
      put.run(KV.index, String(s.index));
      put.run(KV.position, String(Math.round(this.positionMs())));
      put.run(KV.volume, String(this.#volume));
      put.run(KV.muted, this.#muted ? "1" : "0");
      put.run(KV.repeat, this.#queue.repeat);
      put.run(KV.original, JSON.stringify(s.original));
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
        await engine.setVolume(perceptualVolume(this.#volume));
        await engine.setMuted(this.#muted);
      } catch (e) {
        await engine.stop().catch(() => {});
        throw e instanceof RpcError
          ? e
          : new RpcError(
              RpcCode.DEPENDENCY_MISSING,
              `couldn't start mpv: ${(e as Error).message}`,
              {
                name: "mpv",
                hint: "wv doctor",
              },
            );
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
    switch (e.type) {
      case "state":
        this.#engineState = e.state;
        this.#positionMs = e.state.positionMs;
        this.#sampledAt = this.#now();
        this.#emitState();
        break;
      case "position":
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
        if (e.gapless && this.#preload) {
          this.#queue.jump(this.#preload.index);
          this.#loadedUid = this.#preload.uid;
          this.#preload = null;
          this.#positionMs = 0;
          this.#dirty = true;
        }
        this.#emitTrack();
        void this.#maybePreload();
        break;
      case "failed": {
        const title = e.item.kind === "file" ? e.item.path.split("/").pop() : "track";
        this.#o.emit("toast", { level: "warn", text: `Couldn't play ${title} — skipped` });
        this.#o.log.warn("playback failed", { item: e.item, error: e.error });
        // The engine moves on to a preload by itself; when the preload is what failed, it becomes current so
        // the following `ended` continues after it instead of retrying it.
        if (
          this.#preload &&
          this.#loadedUid !== null &&
          e.item.kind === "file" &&
          !this.#isLoadedItem(e.item)
        ) {
          this.#queue.jump(this.#preload.index);
          this.#loadedUid = this.#preload.uid;
          this.#preload = null;
        }
        break;
      }
      case "ended":
        void this.#advance(true).catch((err: Error) =>
          this.#o.log.error("advance failed", { error: err.message }),
        );
        break;
      case "crashed":
        this.#o.emit("toast", { level: "warn", text: "mpv crashed; restarting" });
        this.#o.log.warn("engine crashed", { error: e.error });
        break;
      case "recovered":
        this.#o.log.info("engine recovered");
        this.#emitState();
        break;
    }
  }

  #isLoadedItem(item: Playable): boolean {
    const cur = this.#queue.current;
    if (!cur || cur.uid !== this.#loadedUid || item.kind !== "file") return false;
    return getTracks(this.#o.db, [cur.trackId])[0]?.path === item.path;
  }

  /** Resolve a queue item to something the engine can play. Local files only until M2 adds streaming. */
  #playable(trackId: number): { track: TrackView; item: Playable } | null {
    const track = getTracks(this.#o.db, [trackId])[0];
    if (!track?.path) return null;
    return { track, item: { kind: "file", path: track.path } };
  }

  /** Load the queue's current item. Unplayable items are skipped (with a toast) until one works. */
  async #loadCurrent(opts: { startMs?: number; paused?: boolean }) {
    const engine = await this.#ensureEngine();
    await this.#dropPreload();
    for (let tries = this.#queue.items.length; tries > 0; tries--) {
      const cur = this.#queue.current;
      if (!cur) break;
      const p = this.#playable(cur.trackId);
      if (p) {
        // Set before loading: the engine emits `started` while `load` runs, and its handlers need the new item.
        const previous = this.#loadedUid;
        this.#loadedUid = cur.uid;
        this.#stopped = false;
        this.#positionMs = opts.startMs ?? 0;
        this.#sampledAt = this.#now();
        this.#dirty = true;
        try {
          await engine.load(p.item, opts);
        } catch (e) {
          this.#loadedUid = previous;
          throw e;
        }
        return;
      }
      this.#o.emit("toast", {
        level: "warn",
        text: `Couldn't play track ${cur.trackId} — skipped (no local file)`,
      });
      const next = this.#queue.peekNext(false);
      if (next === null || next === this.#queue.index) break;
      this.#queue.jump(next);
    }
    await this.#stopEngine();
  }

  async #stopEngine() {
    await this.#dropPreload();
    if (this.#engine && this.#loadedUid !== null) await this.#engine.unload();
    this.#loadedUid = null;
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
    if (!engine || !st || this.#preload || this.#loadedUid === null || !this.#o.playback.gapless)
      return;
    // "Next" is relative to the cursor: while the cursor sits on an item not loaded yet, the preload would be wrong.
    if (this.#queue.current?.uid !== this.#loadedUid) return;
    // mpv reports the duration only after the file opened; the catalog duration covers the gap.
    const duration = st.durationMs ?? this.#currentTrack()?.durationMs ?? null;
    if (duration === null || duration - this.#positionMs > PRELOAD_WINDOW_MS) return;
    const next = this.#queue.peekNext(true);
    if (next === null) return;
    const item = this.#queue.items[next]!;
    const p = this.#playable(item.trackId);
    if (!p) return;
    this.#preload = { uid: item.uid, index: next };
    await engine.preload(p.item);
  }

  /** Move to the next item (auto = the previous one ended) and load it; stop at the end of the queue. */
  async #advance(auto: boolean) {
    const next = this.#queue.peekNext(auto);
    if (next === null) {
      await this.#stopEngine();
      return;
    }
    this.#queue.jump(next);
    await this.#loadCurrent({ paused: auto ? false : this.status() === "paused" });
  }

  /** A queue edit may change what follows the current item: forget the preload so it's recomputed. */
  async #queueEdited() {
    this.#dirty = true;
    await this.#dropPreload();
    this.#o.emit("queue.changed", { length: this.#queue.items.length, index: this.#queue.index });
    void this.#maybePreload();
  }

  // ── snapshots ──────────────────────────────────────────────────────────────

  positionMs(): number {
    return this.status() === "playing"
      ? this.#positionMs + (this.#now() - this.#sampledAt)
      : this.#positionMs;
  }

  status(): PlayerSnapshot["status"] {
    if (this.#stopped || this.#queue.current === null) return "stopped";
    if (this.#loadedUid === null) return "paused";
    return this.#engineState?.paused ? "paused" : "playing";
  }

  #currentTrack(): TrackView | null {
    const cur = this.#queue.current;
    return cur ? (getTracks(this.#o.db, [cur.trackId])[0] ?? null) : null;
  }

  snapshot(): PlayerSnapshot {
    const track = this.#currentTrack();
    return {
      status: this.status(),
      track: track && trackInfo(track),
      positionMs: Math.round(this.#positionMs),
      durationMs:
        this.#loadedUid !== null
          ? (this.#engineState?.durationMs ?? track?.durationMs ?? null)
          : (track?.durationMs ?? null),
      volume: this.#volume,
      muted: this.#muted,
      shuffle: this.#queue.shuffle,
      repeat: this.#queue.repeat,
      index: this.#queue.index,
      queueLength: this.#queue.items.length,
      engine: "mpv",
      sampledAt: this.#sampledAt,
    };
  }

  #emitState() {
    this.#o.emit("player.state", this.snapshot());
  }

  #emitTrack() {
    const t = this.#currentTrack();
    this.#o.emit("track.changed", { track: t && trackInfo(t), index: this.#queue.index });
    this.#emitState();
  }

  queueView(): QueueView {
    const items = this.#queue.items;
    const tracks = new Map(
      getTracks(this.#o.db, [...new Set(items.map((x) => x.trackId))]).map((t) => [t.id, t]),
    );
    return {
      index: this.#queue.index,
      items: items.flatMap((x, index) => {
        const t = tracks.get(x.trackId);
        return t ? [{ index, track: trackInfo(t) }] : [];
      }),
      canUndo: this.#queue.canUndo,
      canRedo: this.#queue.canRedo,
    };
  }

  // ── commands ───────────────────────────────────────────────────────────────

  #expand(
    target: { kind: HitKind; id: number } | undefined,
    trackIds: number[] | undefined,
  ): number[] {
    if (trackIds) return trackIds;
    if (!target) return [];
    const db = this.#o.db;
    const ids =
      target.kind === "track"
        ? getTracks(db, [target.id]).map((t) => t.id)
        : target.kind === "album"
          ? albumTrackIds(db, target.id)
          : artistTrackIds(db, target.id);
    if (ids.length === 0)
      throw new RpcError(RpcCode.NOT_FOUND, `no ${target.kind} with id ${target.id}`);
    return ids;
  }

  async play(p: ParsedParams<"player.play">): Promise<PlayerSnapshot> {
    const ids = this.#expand(p.target, p.trackIds);
    if (ids.length > 0) {
      if (p.shuffle !== undefined) this.#queue.setShuffle(p.shuffle);
      this.#queue.replace(ids, p.startIndex ?? 0);
      await this.#queueEdited();
      await this.#loadCurrent({ startMs: p.atMs ?? 0, paused: false });
      return this.snapshot();
    }
    if (this.#queue.current === null) throw new RpcError(RpcCode.NOT_FOUND, "the queue is empty");
    if (p.shuffle !== undefined) {
      this.#queue.setShuffle(p.shuffle);
      await this.#queueEdited();
    }
    if (this.#loadedUid === null || this.#stopped) {
      await this.#loadCurrent({
        startMs: p.atMs ?? (this.#stopped ? 0 : this.#positionMs),
        paused: false,
      });
    } else {
      if (p.atMs !== undefined) await this.#engine!.seek(p.atMs);
      await this.#engine!.play();
    }
    return this.snapshot();
  }

  async pause(): Promise<PlayerSnapshot> {
    if (this.#engine && this.#loadedUid !== null) await this.#engine.pause();
    return this.snapshot();
  }

  async toggle(): Promise<PlayerSnapshot> {
    return this.status() === "playing" ? this.pause() : this.play({});
  }

  async stop(): Promise<PlayerSnapshot> {
    await this.#stopEngine();
    return this.snapshot();
  }

  async next(): Promise<PlayerSnapshot> {
    if (this.#queue.current === null) throw new RpcError(RpcCode.NOT_FOUND, "the queue is empty");
    await this.#advance(false);
    return this.snapshot();
  }

  async prev(): Promise<PlayerSnapshot> {
    if (this.#queue.current === null) throw new RpcError(RpcCode.NOT_FOUND, "the queue is empty");
    const prev = this.#queue.peekPrev();
    if (this.positionMs() > PREV_RESTART_MS || prev === null) return this.seek({ ms: 0 });
    this.#queue.jump(prev);
    await this.#loadCurrent({ paused: this.status() === "paused" });
    return this.snapshot();
  }

  async seek(p: ParsedParams<"player.seek">): Promise<PlayerSnapshot> {
    const duration = this.snapshot().durationMs;
    let ms: number;
    if ("ms" in p) ms = p.ms;
    else if ("deltaMs" in p) ms = this.positionMs() + p.deltaMs;
    else if (duration !== null) ms = p.fraction * duration;
    else throw new RpcError(RpcCode.UNSUPPORTED, "the current track has no known duration");
    ms = Math.max(0, duration !== null ? Math.min(ms, duration) : ms);
    if (this.#engine && this.#loadedUid !== null) await this.#engine.seek(ms);
    this.#positionMs = ms;
    this.#sampledAt = this.#now();
    this.#dirty = true;
    this.#emitState();
    return this.snapshot();
  }

  async volume(p: ParsedParams<"player.volume">): Promise<PlayerSnapshot> {
    this.#volume = Math.round(
      Math.min(Math.max("value" in p ? p.value : this.#volume + p.delta, 0), 100),
    );
    await this.#engine?.setVolume(perceptualVolume(this.#volume));
    this.#dirty = true;
    this.#emitState();
    return this.snapshot();
  }

  async mute(p: ParsedParams<"player.mute">): Promise<PlayerSnapshot> {
    this.#muted = p.on ?? !this.#muted;
    await this.#engine?.setMuted(this.#muted);
    this.#dirty = true;
    this.#emitState();
    return this.snapshot();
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
    const ids = this.#expand(p.target, p.trackIds);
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
    this.#queue.clear();
    await this.#queueEdited();
    await this.#stopEngine();
    return this.queueView();
  }

  async queueUndo(redo: boolean): Promise<QueueView> {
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
}
