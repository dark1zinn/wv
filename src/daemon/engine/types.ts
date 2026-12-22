import type { EngineKind } from "../../ipc/protocol.ts";
import type { Playable } from "../../providers/types.ts";

export type { EngineKind };

/** Playback engines (PLAN §8). The controller owns queue logic; engines only play what they're given. */

export interface EngineState {
  /** Nothing loaded (mpv idle-active). */
  idle: boolean;
  paused: boolean;
  positionMs: number;
  durationMs: number | null;
  /** Engine-native volume 0–100. */
  volume: number;
  muted: boolean;
  /**
   * The volume belongs to a device the user also controls elsewhere (Spotify Connect), 0–100 as shown there: wv shows
   * this one instead of its own. Null when that device has no remote volume. Absent for engines that follow wv's.
   */
  deviceVolume?: number | null;
}

export type EngineEvent =
  /** A full snapshot whenever idle/paused/duration/volume/muted changes. */
  | { type: "state"; state: EngineState }
  /** Playback position, throttled to at most 4 Hz. */
  | { type: "position"; positionMs: number }
  /** An item started playing. `gapless` = it was the preloaded item and playback moved on by itself. */
  | { type: "started"; item: Playable; gapless: boolean }
  /** An item couldn't be played. If a preloaded item exists the engine moves on to it (→ `started`), except after a
   * Spotify item (engine/spotify.ts). */
  | { type: "failed"; item: Playable; error: string; cause?: Error }
  /** Playback reached the end of the last item (nothing preloaded) and the engine is idle. */
  | { type: "ended" }
  /** The engine process died; it is being restarted. */
  | { type: "crashed"; error: string }
  /** The engine came back after a crash and resumed the current item at its last position. */
  | { type: "recovered" };

export interface LoadOptions {
  startMs?: number;
  paused?: boolean;
}

export interface PlaybackEngine {
  readonly kind: EngineKind;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Replace whatever is playing (drops any preload). */
  load(item: Playable, opts?: LoadOptions): Promise<void>;
  /** Queue `item` to start right after the current one (gapless). Replaces an earlier preload. */
  preload(item: Playable): Promise<void>;
  clearPreload(): Promise<void>;
  /** Stop playback and unload (engine stays running, becomes idle). */
  unload(): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(ms: number): Promise<void>;
  setVolume(volume: number): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  state(): EngineState;
  on(listener: (e: EngineEvent) => void): () => void;
}
