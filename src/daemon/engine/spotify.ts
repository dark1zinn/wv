import type { Playable } from "../../providers/types.ts";
import type { PlaybackEngine } from "./types.ts";

/**
 * Spotify as a source (PLAN §6.4): what the Web API player endpoints, the Connect engine, librespot and the resolver
 * agree on. wv never gets Spotify audio; it remote-controls a Spotify device that plays it.
 */

export interface SpotifyDevice {
  id: string;
  name: string;
  /** "Computer", "Smartphone", "Speaker", … */
  type: string;
  active: boolean;
  /** Doesn't accept Web API commands. */
  restricted: boolean;
  /** 0–100; null when the device has no remote volume. */
  volume: number | null;
}

/** `GET /me/player`; null from the API means nothing plays anywhere. */
export interface SpotifyPlayback {
  device: SpotifyDevice;
  playing: boolean;
  /** `spotify:track:…`; null for ads, unknown items and nothing. */
  uri: string | null;
  /** The URI that was asked for, when Spotify plays another release of it in this market. */
  linkedFromUri: string | null;
  progressMs: number;
  durationMs: number | null;
}

/** Why Spotify didn't do it. All but `track` concern every track: the resolver stops asking for a while. */
export type SpotifyFailure =
  /** No device online, or the wanted one isn't. */
  | "no-device"
  /** Spotify Premium required. */
  | "premium"
  /** Not logged in, login expired, or a scope is missing. */
  | "auth"
  /** The device refuses remote control. */
  | "restricted"
  | "rate-limited"
  /** Spotify or the network is down; librespot doesn't run. */
  | "unavailable"
  /** This track can't be played (region, removed). */
  | "track";

export class SpotifyPlaybackError extends Error {
  constructor(
    readonly reason: SpotifyFailure,
    message: string,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SpotifyPlaybackError";
  }
}

/** The Web API player endpoints (`providers/spotify-api/player.ts`). Every failure is a SpotifyPlaybackError. */
export interface SpotifyPlayerApi {
  devices(): Promise<SpotifyDevice[]>;
  playback(): Promise<SpotifyPlayback | null>;
  /** Play one track on the device from `positionMs` (also moves playback there). */
  play(deviceId: string, uri: string, positionMs: number): Promise<void>;
  /** Continue what the device has loaded. */
  resume(deviceId: string): Promise<void>;
  pause(deviceId: string): Promise<void>;
  seek(deviceId: string, ms: number): Promise<void>;
  setVolume(deviceId: string, percent: number): Promise<void>;
}

/** What the resolver asks: turns a Spotify track id into something the Spotify engine can play. */
export interface SpotifySource {
  /** `sources.spotify.enabled`; a missing login is `playable`'s to report. */
  enabled(): boolean;
  /** Picks (and for librespot, starts) the device. Throws SpotifyPlaybackError. */
  playable(trackId: string): Promise<Extract<Playable, { kind: "connect" }>>;
  /** Spotify refused, or (null) played again: `spotify.devices` shows it. */
  report(failure: SpotifyPlaybackError | null): void;
}

/**
 * The engine that plays `connect` items. `load` throws a SpotifyPlaybackError when Spotify refuses. A `failed` event
 * carries one as `cause` and is the last word on the item: no moving on to a preload, no `ended` after it.
 */
export interface SpotifyEngine extends PlaybackEngine {
  readonly kind: "spotify-connect" | "librespot";
}
