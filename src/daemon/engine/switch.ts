import type { Logger } from "../../core/log.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import type { Playable } from "../../providers/types.ts";
import type { SpotifyEngine } from "./spotify.ts";
import type { EngineEvent, EngineKind, EngineState, LoadOptions, PlaybackEngine } from "./types.ts";
import { perceptualVolume } from "./volume.ts";

/**
 * One engine to the player, two behind it (PLAN §8, §6.4): files and streams go to mpv, Spotify tracks to the Spotify
 * engine. Only the active one is heard, literally and in events. Each starts when something first needs it, so a
 * missing mpv doesn't stop Spotify and the other way round.
 */

export interface EngineSwitchOptions {
  log: Logger;
  /** Creates (not starts) mpv. May throw (mpv missing). */
  mpv: () => PlaybackEngine;
  /** Creates (not starts) the configured Spotify engine; asked again after `resetSpotify`. */
  spotify: () => SpotifyEngine;
}

type Side = "mpv" | "spotify";

const IDLE: EngineState = {
  idle: true,
  paused: false,
  positionMs: 0,
  durationMs: null,
  volume: 100,
  muted: false,
};

const sideOf = (item: Playable): Side => (item.kind === "connect" ? "spotify" : "mpv");

export class EngineSwitch implements PlaybackEngine {
  readonly #o: EngineSwitchOptions;
  readonly #listeners = new Set<(e: EngineEvent) => void>();
  readonly #engines: Partial<Record<Side, PlaybackEngine>> = {};
  readonly #starting: Partial<Record<Side, Promise<PlaybackEngine>>> = {};
  #active: Side = "mpv";
  /** Next item for the other engine: loaded there when the current one is over. */
  #held: Playable | null = null;
  /** The held item is being loaded: its `started` counts as moving on by itself. */
  #movingOn = false;
  #volume = 100;
  #muted = false;

  constructor(opts: EngineSwitchOptions) {
    this.#o = opts;
  }

  get kind(): EngineKind {
    return this.#engines[this.#active]?.kind ?? "mpv";
  }

  /** Engines start on first use; there is nothing to do yet. */
  async start(): Promise<void> {}

  async stop(): Promise<void> {
    this.#held = null;
    await Promise.all(Object.values(this.#engines).map((e) => e.stop()));
    delete this.#engines.mpv;
    delete this.#engines.spotify;
  }

  /** The Spotify engine or its device setting changed: the next Spotify track gets a fresh one. */
  async resetSpotify(): Promise<void> {
    const old = this.#engines.spotify;
    if (!old) return;
    delete this.#engines.spotify;
    // Nothing is emitted: the player reloads what was playing at the position it knows.
    if (this.#active === "spotify") this.#active = "mpv";
    await old.stop();
  }

  async load(item: Playable, opts?: LoadOptions): Promise<void> {
    this.#held = null;
    const side = sideOf(item);
    const engine = await this.#engine(side);
    await this.#activate(side);
    await engine.load(item, opts);
  }

  async preload(item: Playable): Promise<void> {
    if (sideOf(item) === this.#active) {
      this.#held = null;
      await this.#current()?.preload(item);
    } else {
      await this.#current()?.clearPreload();
      this.#held = item;
    }
  }

  async clearPreload(): Promise<void> {
    this.#held = null;
    await this.#current()?.clearPreload();
  }

  async unload(): Promise<void> {
    this.#held = null;
    await this.#current()?.unload();
  }

  async play(): Promise<void> {
    await this.#current()?.play();
  }

  async pause(): Promise<void> {
    await this.#current()?.pause();
  }

  async seek(ms: number): Promise<void> {
    await this.#current()?.seek(ms);
  }

  async setVolume(volume: number): Promise<void> {
    const e = this.#current();
    // A Connect device's volume isn't wv's: mpv keeps its own.
    if (e?.kind !== "spotify-connect") this.#volume = volume;
    else return e.setVolume(volume);
    if (e) await this.#pushVolume(this.#active, e);
  }

  async setMuted(muted: boolean): Promise<void> {
    this.#muted = muted;
    await this.#current()?.setMuted(muted);
  }

  state(): EngineState {
    return this.#current()?.state() ?? { ...IDLE, volume: this.#volume, muted: this.#muted };
  }

  on(listener: (e: EngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #current(): PlaybackEngine | undefined {
    return this.#engines[this.#active];
  }

  #engine(side: Side): Promise<PlaybackEngine> {
    const running = this.#engines[side];
    if (running) return Promise.resolve(running);
    this.#starting[side] ??= (async () => {
      const engine = side === "mpv" ? this.#o.mpv() : this.#o.spotify();
      engine.on((e) => this.#onEvent(side, engine, e));
      try {
        await engine.start();
      } catch (e) {
        await engine.stop().catch(() => {});
        if (side === "spotify" || e instanceof RpcError) throw e;
        throw new RpcError(
          RpcCode.DEPENDENCY_MISSING,
          `couldn't start mpv: ${e instanceof Error ? e.message : String(e)}`,
          { name: "mpv", hint: "wv doctor" },
        );
      }
      this.#engines[side] = engine;
      if (side === "mpv") {
        await this.#pushVolume(side, engine);
        await engine.setMuted(this.#muted);
      }
      return engine;
    })().finally(() => delete this.#starting[side]);
    return this.#starting[side];
  }

  /** Silence the other engine before this one plays. */
  async #activate(side: Side): Promise<void> {
    if (this.#active === side) return;
    const old = this.#current();
    this.#active = side;
    if (old) {
      await old
        .unload()
        .catch((e: unknown) => this.#o.log.warn("unloading the other engine failed", { error: e }));
    }
    const engine = this.#engines[side]!;
    // A Connect device is the user's: its volume stays as it is.
    if (engine.kind === "spotify-connect") {
      if (this.#muted) await engine.setMuted(true);
      return;
    }
    await this.#pushVolume(side, engine);
    await engine.setMuted(this.#muted);
  }

  async #pushVolume(side: Side, engine: PlaybackEngine): Promise<void> {
    // Spotify devices apply their own curve to a 0–100 volume.
    await engine.setVolume(side === "mpv" ? perceptualVolume(this.#volume) : this.#volume);
  }

  #onEvent(side: Side, engine: PlaybackEngine, e: EngineEvent): void {
    if (side !== this.#active || engine !== (this.#engines[side] ?? engine)) return;
    if (e.type === "failed" && e.item.kind === "connect") {
      // The player finds another source for the same track; what was to follow waits for that.
      this.#held = null;
      this.#emit(e);
      return;
    }
    const over = e.type === "ended" || e.type === "failed";
    if (over && this.#held) {
      const next = this.#held;
      this.#held = null;
      if (e.type === "failed") this.#emit(e);
      void this.#moveOn(next);
      return;
    }
    if (e.type === "started" && this.#movingOn) {
      this.#movingOn = false;
      this.#emit({ ...e, gapless: true });
      return;
    }
    this.#emit(e);
  }

  /**
   * Same contract as an engine moving on to its preload: `started` with `gapless`, else `failed` then `ended` (only
   * `failed` for a Spotify item, which the player retries from another source).
   */
  async #moveOn(item: Playable): Promise<void> {
    this.#movingOn = true;
    try {
      const side = sideOf(item);
      const engine = await this.#engine(side);
      await this.#activate(side);
      await engine.load(item);
    } catch (e) {
      this.#emit({
        type: "failed",
        item,
        error: e instanceof Error ? e.message : String(e),
        ...(e instanceof Error ? { cause: e } : {}),
      });
      if (item.kind !== "connect") this.#emit({ type: "ended" });
    } finally {
      this.#movingOn = false;
    }
  }

  #emit(e: EngineEvent): void {
    for (const l of this.#listeners) l(e);
  }
}
