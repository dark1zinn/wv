import type { SpotifyEngine } from "../../src/daemon/engine/spotify.ts";
import type {
  EngineEvent,
  EngineKind,
  EngineState,
  LoadOptions,
  PlaybackEngine,
} from "../../src/daemon/engine/types.ts";
import type { Playable } from "../../src/providers/types.ts";

/** In-memory engine: records calls and lets tests drive engine events. */
export class FakeEngine implements PlaybackEngine {
  calls: string[] = [];
  /** Set: the next `load` / `play` throws it (once). */
  failLoad: Error | null = null;
  failPlay: Error | null = null;
  loaded: Playable | null = null;
  preloaded: Playable | null = null;
  #state: EngineState = {
    idle: true,
    paused: false,
    positionMs: 0,
    durationMs: null,
    volume: 100,
    muted: false,
  };
  #listeners = new Set<(e: EngineEvent) => void>();

  constructor(readonly kind: EngineKind = "mpv") {}

  #path(p: Playable) {
    return p.kind === "file" ? p.path : p.kind === "url" ? p.url : p.uri;
  }

  emit(e: EngineEvent) {
    if (e.type === "state") this.#state = e.state;
    for (const l of this.#listeners) l(e);
  }

  /** Simulate mpv moving on to the preloaded item by itself. */
  advanceGapless() {
    const next = this.preloaded!;
    this.loaded = next;
    this.preloaded = null;
    this.emit({ type: "started", item: next, gapless: true });
  }

  setState(s: Partial<EngineState>) {
    this.emit({ type: "state", state: { ...this.#state, ...s } });
  }

  async start() {
    this.calls.push("start");
  }
  async stop() {
    this.calls.push("stop");
  }
  async load(item: Playable, opts?: LoadOptions) {
    this.calls.push(
      `load ${this.#path(item)}${opts?.startMs ? ` @${opts.startMs}` : ""}${opts?.paused ? " paused" : ""}`,
    );
    const err = this.failLoad;
    this.failLoad = null;
    if (err) throw err;
    this.loaded = item;
    this.preloaded = null;
    this.#state = {
      ...this.#state,
      idle: false,
      paused: !!opts?.paused,
      positionMs: opts?.startMs ?? 0,
    };
    this.emit({ type: "started", item, gapless: false });
  }
  async preload(item: Playable) {
    this.calls.push(`preload ${this.#path(item)}`);
    this.preloaded = item;
  }
  async clearPreload() {
    if (this.preloaded) this.calls.push("clearPreload");
    this.preloaded = null;
  }
  async unload() {
    this.calls.push("unload");
    this.loaded = null;
    this.preloaded = null;
    this.#state = { ...this.#state, idle: true };
  }
  async play() {
    this.calls.push("play");
    const err = this.failPlay;
    this.failPlay = null;
    if (err) throw err;
    this.#state = { ...this.#state, paused: false };
  }
  async pause() {
    this.calls.push("pause");
    this.#state = { ...this.#state, paused: true };
  }
  async seek(ms: number) {
    this.calls.push(`seek ${ms}`);
    this.#state = { ...this.#state, positionMs: ms };
  }
  async setVolume(v: number) {
    this.calls.push(`volume ${v}`);
    this.#state = { ...this.#state, volume: v };
  }
  async setMuted(m: boolean) {
    this.calls.push(`muted ${m}`);
    this.#state = { ...this.#state, muted: m };
  }
  state() {
    return this.#state;
  }
  on(listener: (e: EngineEvent) => void) {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }
}

/** A FakeEngine standing in for a Spotify engine. */
export function fakeSpotifyEngine(kind: SpotifyEngine["kind"] = "spotify-connect") {
  return new FakeEngine(kind) as FakeEngine & SpotifyEngine;
}
