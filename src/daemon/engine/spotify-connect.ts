import type { Logger } from "../../core/log.ts";
import { errorText } from "../../core/net/http.ts";
import type { Playable } from "../../providers/types.ts";
import {
  type SpotifyEngine,
  type SpotifyPlayback,
  SpotifyPlaybackError,
  type SpotifyPlayerApi,
} from "./spotify.ts";
import type { EngineEvent, EngineState, LoadOptions } from "./types.ts";

/**
 * Plays `connect` items by remote-controlling a Spotify device through the Web API (PLAN §6.4). Spotify never says when
 * something happens, so the engine predicts the position locally and corrects it by polling `GET /me/player`, whose
 * answers lag commands by a second or two. Whatever the user does on the device itself wins: wv follows, never fights.
 * librespot can feed exact events through `onDeviceEvent`; polling then only backs them up.
 */

type ConnectItem = Extract<Playable, { kind: "connect" }>;

export interface EngineTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: EngineTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as Timer),
};

/** What the device reports by itself (librespot `--onevent`); `positionMs` is as of the call. */
export type SpotifyDeviceEvent =
  | {
      type: "playing" | "paused";
      uri: string | null;
      positionMs: number;
      durationMs?: number | null;
    }
  | { type: "seeked"; positionMs: number; uri?: string | null }
  /** The track played to its end. */
  | { type: "ended"; uri: string | null }
  /** The device can't play the track. */
  | { type: "unavailable"; uri: string | null }
  | { type: "volume"; percent: number }
  /** The device lost its Spotify session or went away. */
  | { type: "lost"; error: string };

export interface SpotifyConnectEngineOptions {
  api: SpotifyPlayerApi;
  log: Logger;
  kind?: "spotify-connect" | "librespot";
  /** Someone looks at the position (TUI focused): poll faster. */
  watching: () => boolean;
  /** The device volume is the user's (official clients): report it as `deviceVolume`, change it only when asked. */
  deviceVolume: boolean;
  now?: () => number;
  timers?: EngineTimers;
}

const POLL_WATCHING_MS = 1000;
const POLL_MS = 5000;
/** First look after a command: Spotify has usually caught up by then. */
const AFTER_COMMAND_MS = 1000;
/** A poll arriving this long after a command may still show the state before it. */
const SETTLE_MS = 3000;
/** Look again this long after the predicted end of the track. */
const END_POLL_MS = 500;
/** A reported position this close to the predicted one is jitter (network, rounding), not a seek. */
const JITTER_MS = 1500;
/** A stop or a new track this close to the predicted end is the track ending. */
const END_SLACK_MS = 2500;
const POSITION_INTERVAL_MS = 250;
/** Polls may fail this long (network down, Spotify 5xx) before the track counts as failed. */
const FAIL_AFTER_MS = 20_000;
/** Paused this long, the device may have moved on: `play` loads the track again instead of resuming. */
const RELOAD_AFTER_MS = 30_000;
/** A device event for another track this soon after ours ended is Spotify's autoplay. */
const AUTOPLAY_WINDOW_MS = 10_000;

/** What a command just told the device; polls disagreeing with it before `until` predate it. */
interface Expectation {
  until: number;
  playing: boolean;
  /** The command set the position too. */
  position: boolean;
}

export class SpotifyConnectEngine implements SpotifyEngine {
  readonly kind: "spotify-connect" | "librespot";
  readonly #o: SpotifyConnectEngineOptions;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #timers: EngineTimers;
  readonly #listeners = new Set<(e: EngineEvent) => void>();
  readonly #st: EngineState;

  #cur: ConnectItem | null = null;
  #preload: ConnectItem | null = null;
  /** The device has our track: false while a paused load waits for `play` and after someone took the device over. */
  #onDevice = false;
  #pausedByUs = false;
  #pausedAt = 0;
  /** Position at `#anchor`; it moves on from there while playing. */
  #posMs = 0;
  #anchor = 0;
  #expect: Expectation | null = null;
  /** The device showed our track since we last started it. */
  #confirmed = false;
  /** The URI Spotify plays for ours (another release of it, `linked_from`). */
  #playedUri: string | null = null;
  #volumeExpect: { value: number; until: number } | null = null;
  /** Device volume to restore on unmute. */
  #unmuteVolume: number | null = null;
  /** What wv last set on which device (librespot, mute). */
  #applied: { deviceId: string; percent: number } | null = null;
  /** Bumped by every command: a poll that started before one is stale. */
  #seq = 0;
  #pollTimer: unknown = null;
  #polling = false;
  #posTimer: unknown = null;
  #lastPosEmit = Number.NEGATIVE_INFINITY;
  #lastPos = -1;
  #failingSince: number | null = null;
  /** The device sends events: polling only backs them up. */
  #events = false;
  #endedOn: { deviceId: string; at: number } | null = null;
  #stopped = false;

  constructor(opts: SpotifyConnectEngineOptions) {
    this.#o = opts;
    this.kind = opts.kind ?? "spotify-connect";
    this.#log = opts.log.child({ engine: this.kind });
    this.#now = opts.now ?? Date.now;
    this.#timers = opts.timers ?? realTimers;
    this.#st = {
      idle: true,
      paused: false,
      positionMs: 0,
      durationMs: null,
      volume: 100,
      muted: false,
      ...(opts.deviceVolume && { deviceVolume: null }),
    };
  }

  async start(): Promise<void> {
    this.#stopped = false;
  }

  async stop(): Promise<void> {
    await this.unload();
    this.#stopped = true;
  }

  async load(item: Playable, opts: LoadOptions = {}): Promise<void> {
    if (item.kind !== "connect") throw new Error(`${this.kind} plays only Spotify tracks`);
    const prev = this.#cur && this.#onDevice && !this.#st.paused ? this.#cur : null;
    this.#seq++;
    this.#clearTimers();
    this.#cur = item;
    this.#onDevice = false;
    this.#preload = null;
    this.#expect = null;
    this.#endedOn = null;
    this.#failingSince = null;
    this.#playedUri = null;
    this.#setPosition(Math.max(0, opts.startMs ?? 0));
    // Playing the new track replaces the old one on the same device; anywhere else it has to be stopped.
    if (prev && (opts.paused || prev.deviceId !== item.deviceId)) {
      await this.#o.api
        .pause(prev.deviceId)
        .catch((e: unknown) =>
          this.#log.warn("pausing the device failed", { error: errorText(e) }),
        );
    }
    if (opts.paused) {
      // Spotify can't load a track paused: it starts on `play`.
      this.#pausedByUs = true;
      this.#update({ idle: false, paused: true, durationMs: null });
      this.#emitPosition();
      this.#emit({ type: "started", item, gapless: false });
      return;
    }
    const seq = this.#seq;
    try {
      await this.#start(item);
    } catch (e) {
      if (seq === this.#seq) this.#goIdle();
      throw e;
    }
    if (seq !== this.#seq) return;
    this.#update({ idle: false, paused: false, durationMs: null });
    this.#emit({ type: "started", item, gapless: false });
    this.#emitPosition();
  }

  async preload(item: Playable): Promise<void> {
    this.#preload = item.kind === "connect" ? item : null;
  }

  async clearPreload(): Promise<void> {
    this.#preload = null;
  }

  async unload(): Promise<void> {
    const cur = this.#cur;
    const wasPlaying = cur !== null && this.#onDevice && !this.#st.paused;
    const settling = this.#expect !== null && this.#now() < this.#expect.until;
    this.#seq++;
    this.#preload = null;
    this.#goIdle();
    if (!cur || !wasPlaying) return;
    // Only silence the device if it still plays our track; right after a command Spotify can't tell yet.
    if (!settling) {
      const s = await this.#o.api.playback().catch(() => undefined);
      if (s !== undefined && !(s !== null && this.#isOurs(s, cur) && s.playing)) return;
    }
    await this.#o.api
      .pause(cur.deviceId)
      .catch((e: unknown) => this.#log.warn("pausing the device failed", { error: errorText(e) }));
  }

  async play(): Promise<void> {
    const cur = this.#cur;
    if (!cur) return;
    if (!this.#onDevice) {
      // A paused load or a track someone else replaced: put ours (back) on the device.
      const seq = ++this.#seq;
      try {
        await this.#start(cur);
      } catch (e) {
        if (seq === this.#seq && cur === this.#cur) this.#fail(this.#playbackError(e));
        return;
      }
      if (seq !== this.#seq) return;
      this.#update({ paused: false });
      return;
    }
    if (!this.#st.paused) return;
    const seq = ++this.#seq;
    const pos = this.#position();
    if (this.#pausedByUs && this.#now() - this.#pausedAt >= RELOAD_AFTER_MS) {
      await this.#o.api.play(cur.deviceId, cur.uri, pos);
      this.#confirmed = false;
    } else {
      try {
        await this.#o.api.resume(cur.deviceId);
      } catch (e) {
        // Nothing to resume there any more ("Restriction violated", no active device): start it afresh.
        if (
          !(e instanceof SpotifyPlaybackError) ||
          (e.reason !== "restricted" && e.reason !== "no-device")
        ) {
          throw e;
        }
        await this.#o.api.play(cur.deviceId, cur.uri, pos);
        this.#confirmed = false;
      }
    }
    if (seq !== this.#seq) return;
    this.#pausedByUs = false;
    this.#setPosition(pos);
    this.#expect = { until: this.#now() + SETTLE_MS, playing: true, position: false };
    this.#update({ paused: false });
    this.#startTicker();
    this.#schedulePoll(AFTER_COMMAND_MS);
  }

  async pause(): Promise<void> {
    const cur = this.#cur;
    if (!cur || this.#st.paused) return;
    const seq = ++this.#seq;
    const pos = this.#position();
    try {
      await this.#o.api.pause(cur.deviceId);
    } catch (e) {
      // Spotify refuses to pause what is already paused ("Restriction violated").
      if (!(e instanceof SpotifyPlaybackError) || e.reason !== "restricted") throw e;
      const s = await this.#o.api.playback().catch(() => null);
      if (s && this.#isOurs(s, cur) && s.playing) throw e;
    }
    if (seq !== this.#seq) return;
    this.#setPosition(pos);
    this.#pausedByUs = true;
    this.#pausedAt = this.#now();
    this.#expect = null;
    this.#clearTimers();
    this.#update({ paused: true });
    this.#emitPosition();
  }

  async seek(ms: number): Promise<void> {
    const cur = this.#cur;
    if (!cur) return;
    const target = Math.max(0, Math.round(ms));
    if (this.#onDevice) {
      this.#seq++;
      await this.#o.api.seek(cur.deviceId, target);
      if (cur !== this.#cur) return;
      this.#expect = { until: this.#now() + SETTLE_MS, playing: !this.#st.paused, position: true };
      this.#schedulePoll(AFTER_COMMAND_MS);
    }
    this.#setPosition(target);
    this.#emitPosition();
  }

  async setVolume(volume: number): Promise<void> {
    const v = Math.round(Math.min(100, Math.max(0, volume)));
    if (!this.#o.deviceVolume) {
      this.#update({ volume: v });
      if (this.#cur && !this.#st.muted) await this.#setDeviceVolume(this.#cur.deviceId, v);
      return;
    }
    if (this.#st.muted) {
      // Takes effect on unmute, as with mpv.
      this.#unmuteVolume = v;
      return;
    }
    if (!this.#cur) return;
    await this.#setDeviceVolume(this.#cur.deviceId, v);
    this.#update({ volume: v, deviceVolume: v });
  }

  async setMuted(muted: boolean): Promise<void> {
    if (muted === this.#st.muted) return;
    const cur = this.#cur;
    if (!this.#o.deviceVolume) {
      this.#update({ muted });
      if (cur) await this.#setDeviceVolume(cur.deviceId, muted ? 0 : this.#st.volume);
      return;
    }
    if (muted) this.#unmuteVolume = this.#st.deviceVolume ?? null;
    const target = muted ? 0 : (this.#unmuteVolume ?? this.#st.volume);
    if (cur) {
      await this.#setDeviceVolume(cur.deviceId, target);
      this.#update({ deviceVolume: target, volume: target });
    }
    if (!muted) this.#unmuteVolume = null;
    this.#update({ muted });
  }

  state(): EngineState {
    return { ...this.#st, positionMs: Math.round(this.#position()) };
  }

  on(listener: (e: EngineEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Exact news from the device (librespot): replaces what polling would find out later. */
  onDeviceEvent(e: SpotifyDeviceEvent): void {
    this.#events = true;
    const cur = this.#cur;
    if (!cur) {
      // Our track ended and the device's autoplay started another one: silence it.
      const ended = this.#endedOn;
      if (e.type === "playing" && ended && this.#now() - ended.at < AUTOPLAY_WINDOW_MS) {
        this.#endedOn = null;
        this.#o.api
          .pause(ended.deviceId)
          .catch((err: unknown) =>
            this.#log.warn("pausing autoplay failed", { error: errorText(err) }),
          );
      }
      return;
    }
    if (!this.#onDevice) return;
    if (e.type === "volume") {
      this.#observeVolume(e.percent, true);
      return;
    }
    if (e.type === "lost") {
      this.#log.info("device lost its session", { error: e.error });
      this.#away();
      return;
    }
    const uri = e.uri ?? null;
    const ours = uri === null || uri === cur.uri || uri === this.#playedUri;
    if (!ours) {
      // The previous track may still report after we replaced it.
      if (this.#expect && this.#now() < this.#expect.until) return;
      if (e.type === "playing" || e.type === "paused") this.#notOurs(e.type === "playing", true);
      return;
    }
    switch (e.type) {
      case "playing":
      case "paused": {
        this.#confirmed = true;
        this.#expect = null;
        if (e.durationMs != null) this.#update({ durationMs: e.durationMs });
        this.#setPosition(e.positionMs);
        const paused = e.type === "paused";
        if (paused !== this.#st.paused) {
          this.#pausedByUs = false;
          this.#update({ paused });
        }
        this.#emitPosition();
        this.#startTicker();
        this.#schedulePoll();
        return;
      }
      case "seeked":
        this.#expect = null;
        this.#setPosition(e.positionMs);
        this.#emitPosition();
        this.#schedulePoll();
        return;
      case "ended":
        void this.#finish(false);
        return;
      case "unavailable":
        this.#fail(new SpotifyPlaybackError("track", "Spotify can't play this track"));
        return;
    }
  }

  /** Puts `item` on its device at the current position. */
  async #start(item: ConnectItem): Promise<void> {
    this.#clearTimers();
    await this.#prepareVolume(item.deviceId);
    const pos = this.#position();
    await this.#o.api.play(item.deviceId, item.uri, pos);
    if (item !== this.#cur) return;
    this.#onDevice = true;
    this.#pausedByUs = false;
    this.#confirmed = false;
    this.#failingSince = null;
    this.#setPosition(pos);
    this.#expect = { until: this.#now() + SETTLE_MS, playing: true, position: true };
    this.#startTicker();
    this.#schedulePoll(AFTER_COMMAND_MS);
  }

  /** Before a device first plays for us: wv's volume (librespot), or silence when muted. */
  async #prepareVolume(deviceId: string): Promise<void> {
    if (this.#applied?.deviceId === deviceId) return;
    if (!this.#o.deviceVolume) {
      await this.#setDeviceVolume(deviceId, this.#st.muted ? 0 : this.#st.volume).catch(
        (e: unknown) => this.#log.warn("setting the volume failed", { error: errorText(e) }),
      );
      return;
    }
    if (!this.#st.muted) return;
    try {
      const device = (await this.#o.api.devices()).find((d) => d.id === deviceId);
      this.#unmuteVolume = device?.volume ?? null;
      await this.#setDeviceVolume(deviceId, 0);
      this.#update({ deviceVolume: 0 });
    } catch (e) {
      this.#log.warn("muting the device failed", { error: errorText(e) });
    }
  }

  async #setDeviceVolume(deviceId: string, percent: number): Promise<void> {
    await this.#o.api.setVolume(deviceId, percent);
    this.#applied = { deviceId, percent };
    this.#volumeExpect = { value: percent, until: this.#now() + SETTLE_MS };
  }

  #isOurs(s: SpotifyPlayback, item: ConnectItem): boolean {
    return s.device.id === item.deviceId && (s.uri === item.uri || s.linkedFromUri === item.uri);
  }

  #position(): number {
    if (!this.#cur || !this.#onDevice || this.#st.paused) return this.#posMs;
    const pos = this.#posMs + (this.#now() - this.#anchor);
    return Math.min(pos, this.#st.durationMs ?? pos);
  }

  #setPosition(ms: number): void {
    this.#posMs = ms;
    this.#anchor = this.#now();
  }

  #schedulePoll(delayMs?: number): void {
    if (this.#pollTimer !== null) this.#timers.clearTimeout(this.#pollTimer);
    this.#pollTimer = null;
    if (this.#stopped || !this.#cur || !this.#onDevice || this.#pausedByUs) return;
    let delay = delayMs ?? (!this.#events && this.#o.watching() ? POLL_WATCHING_MS : POLL_MS);
    const dur = this.#st.durationMs;
    if (!this.#st.paused && dur !== null) {
      delay = Math.min(delay, Math.max(0, dur - this.#position()) + END_POLL_MS);
    }
    this.#pollTimer = this.#timers.setTimeout(() => {
      this.#pollTimer = null;
      void this.#poll();
    }, delay);
  }

  async #poll(): Promise<void> {
    const cur = this.#cur;
    if (this.#polling || !cur) return;
    this.#polling = true;
    const seq = this.#seq;
    let s: SpotifyPlayback | null;
    try {
      s = await this.#o.api.playback();
    } catch (e) {
      this.#polling = false;
      if (cur === this.#cur && !this.#stopped) this.#pollFailed(this.#playbackError(e));
      return;
    }
    this.#polling = false;
    if (cur !== this.#cur || this.#stopped) return;
    this.#failingSince = null;
    // A command went out meanwhile: this answer may predate it.
    if (seq === this.#seq && this.#onDevice && !this.#pausedByUs) this.#observe(cur, s);
    if (cur === this.#cur && this.#pollTimer === null) this.#schedulePoll();
  }

  #pollFailed(err: SpotifyPlaybackError): void {
    if (err.reason === "premium" || err.reason === "auth") {
      this.#fail(err);
      return;
    }
    if (err.reason === "rate-limited") {
      this.#schedulePoll(Math.max(err.retryAfterMs ?? POLL_MS, POLL_MS));
      return;
    }
    const now = this.#now();
    if (this.#failingSince === null) {
      this.#failingSince = now;
      this.#log.warn("polling Spotify failed", { error: err.message });
    }
    if (now - this.#failingSince >= FAIL_AFTER_MS) {
      this.#fail(new SpotifyPlaybackError("unavailable", `Spotify doesn't answer: ${err.message}`));
      return;
    }
    this.#schedulePoll();
  }

  #observe(cur: ConnectItem, s: SpotifyPlayback | null): void {
    const ours = s !== null && this.#isOurs(s, cur);
    const pos = this.#position();
    const ex = this.#expect;
    if (ex) {
      const agrees =
        ours &&
        s.playing === ex.playing &&
        (!ex.position || Math.abs(s.progressMs - pos) < JITTER_MS);
      if (!agrees && this.#now() < ex.until) return;
      this.#expect = null;
    }
    if (!ours) {
      if (!this.#confirmed && (s === null || s.device.id === cur.deviceId)) {
        // Spotify accepted the command but the device never played the track.
        this.#fail(new SpotifyPlaybackError("track", "Spotify didn't play the track"));
        return;
      }
      this.#notOurs(s !== null && s.playing, s === null || s.device.id === cur.deviceId);
      return;
    }
    this.#confirmed = true;
    this.#playedUri = s.uri;
    this.#observeVolume(s.device.volume, false);
    if (s.durationMs !== null) this.#update({ durationMs: s.durationMs });
    const dur = this.#st.durationMs;
    const nearEnd = !this.#st.paused && dur !== null && pos >= dur - END_SLACK_MS;
    // Stopped at the end, or back at the start (repeat): the track is over.
    const atEdge =
      s.progressMs <= END_SLACK_MS || (dur !== null && s.progressMs >= dur - END_SLACK_MS);
    if (nearEnd && atEdge && (!s.playing || s.progressMs <= END_SLACK_MS)) {
      void this.#finish(s.playing);
      return;
    }
    if (s.playing === this.#st.paused) {
      // Paused or resumed on the device itself.
      this.#setPosition(s.progressMs);
      this.#pausedByUs = false;
      this.#update({ paused: !s.playing });
      this.#emitPosition();
      this.#startTicker();
      return;
    }
    if (Math.abs(s.progressMs - pos) > JITTER_MS) {
      this.#setPosition(s.progressMs);
      this.#emitPosition();
    }
  }

  /** The device plays something else (`playing`), or nothing. */
  #notOurs(playing: boolean, sameDevice: boolean): void {
    const dur = this.#st.durationMs;
    const nearEnd = !this.#st.paused && dur !== null && this.#position() >= dur - END_SLACK_MS;
    if (nearEnd && sameDevice) {
      // Our track ended and Spotify moved on by itself (autoplay) or stopped.
      void this.#finish(playing);
      return;
    }
    this.#away();
  }

  /** Someone else has the device now: hold our track where it was, `play` brings it back. */
  #away(): void {
    if (!this.#cur || !this.#onDevice) return;
    this.#log.info("the device plays something else now; holding the track");
    this.#setPosition(this.#position());
    this.#onDevice = false;
    this.#pausedByUs = false;
    this.#expect = null;
    this.#clearTimers();
    this.#update({ paused: true });
    this.#emitPosition();
  }

  /** The current track is over: the preload follows, else `ended` (and the device's autoplay is silenced). */
  async #finish(silence: boolean): Promise<void> {
    const cur = this.#cur;
    if (!cur) return;
    const next = this.#preload;
    this.#preload = null;
    this.#seq++;
    this.#clearTimers();
    // Playing the next track on the same device replaces the autoplay one anyway.
    const pauseOld =
      silence && next?.deviceId !== cur.deviceId
        ? this.#o.api
            .pause(cur.deviceId)
            .catch((e: unknown) =>
              this.#log.warn("pausing autoplay failed", { error: errorText(e) }),
            )
        : null;
    if (!next) {
      this.#endedOn = { deviceId: cur.deviceId, at: this.#now() };
      this.#goIdle();
      this.#emit({ type: "ended" });
      await pauseOld;
      return;
    }
    this.#cur = next;
    this.#onDevice = false;
    this.#playedUri = null;
    this.#setPosition(0);
    this.#update({ durationMs: null });
    const seq = this.#seq;
    try {
      await this.#start(next);
    } catch (e) {
      if (seq !== this.#seq) return;
      this.#cur = null;
      this.#emit({
        type: "failed",
        item: next,
        error: errorText(e),
        cause: this.#playbackError(e),
      });
      this.#goIdle();
      return;
    }
    if (seq !== this.#seq) return;
    this.#update({ paused: false });
    this.#emit({ type: "started", item: next, gapless: true });
    this.#emitPosition();
  }

  /** The last word on the current item: no preload, no `ended`. */
  #fail(err: SpotifyPlaybackError): void {
    const cur = this.#cur;
    if (!cur) return;
    this.#log.warn("spotify playback failed", { reason: err.reason, error: err.message });
    this.#seq++;
    this.#preload = null;
    this.#cur = null;
    this.#emit({ type: "failed", item: cur, error: err.message, cause: err });
    this.#goIdle();
  }

  #goIdle(): void {
    this.#cur = null;
    this.#onDevice = false;
    this.#pausedByUs = false;
    this.#expect = null;
    this.#failingSince = null;
    this.#clearTimers();
    this.#setPosition(0);
    this.#update({ idle: true, paused: false, durationMs: null });
  }

  #observeVolume(volume: number | null, exact: boolean): void {
    if (!this.#o.deviceVolume) return;
    const ex = this.#volumeExpect;
    if (!exact && ex && volume !== ex.value && this.#now() < ex.until) return;
    this.#volumeExpect = null;
    if (volume === this.#st.deviceVolume) return;
    // Turned up on the device while muted here: it isn't muted any more.
    const unmuted = this.#st.muted && volume !== null && volume > 0;
    if (unmuted) this.#unmuteVolume = null;
    this.#update({
      deviceVolume: volume,
      ...(volume !== null && { volume }),
      ...(unmuted && { muted: false }),
    });
  }

  #playbackError(e: unknown): SpotifyPlaybackError {
    return e instanceof SpotifyPlaybackError
      ? e
      : new SpotifyPlaybackError("unavailable", errorText(e));
  }

  #startTicker(): void {
    if (this.#posTimer !== null || !this.#cur || !this.#onDevice || this.#st.paused) return;
    this.#posTimer = this.#timers.setTimeout(() => this.#tick(), POSITION_INTERVAL_MS);
  }

  #tick(): void {
    this.#posTimer = null;
    if (!this.#cur || !this.#onDevice || this.#st.paused) return;
    // Held at the end until Spotify says what comes next.
    if (Math.round(this.#position()) !== this.#lastPos) this.#emitNow();
    this.#startTicker();
  }

  /** Reports the position now, or as soon as the 4 Hz limit allows. */
  #emitPosition(): void {
    const since = this.#now() - this.#lastPosEmit;
    if (since >= POSITION_INTERVAL_MS) {
      this.#emitNow();
      return;
    }
    if (this.#posTimer !== null) this.#timers.clearTimeout(this.#posTimer);
    this.#posTimer = this.#timers.setTimeout(() => {
      this.#posTimer = null;
      this.#emitNow();
      this.#startTicker();
    }, POSITION_INTERVAL_MS - since);
  }

  #emitNow(): void {
    this.#lastPosEmit = this.#now();
    this.#lastPos = Math.round(this.#position());
    this.#emit({ type: "position", positionMs: this.#lastPos });
  }

  #clearTimers(): void {
    if (this.#pollTimer !== null) this.#timers.clearTimeout(this.#pollTimer);
    if (this.#posTimer !== null) this.#timers.clearTimeout(this.#posTimer);
    this.#pollTimer = null;
    this.#posTimer = null;
  }

  /** Applies `patch`; a `state` event when anything changed. */
  #update(patch: Partial<EngineState>): void {
    let changed = false;
    for (const [k, val] of Object.entries(patch) as [keyof EngineState, unknown][]) {
      if (this.#st[k] === val) continue;
      (this.#st as unknown as Record<string, unknown>)[k] = val;
      changed = true;
    }
    if (changed) this.#emit({ type: "state", state: this.state() });
  }

  #emit(e: EngineEvent): void {
    for (const l of this.#listeners) {
      try {
        l(e);
      } catch (err) {
        this.#log.error("engine listener threw", { err, event: e.type });
      }
    }
  }
}
