import type { Config } from "../core/config/schema.ts";
import type { Logger } from "../core/log.ts";
import { errorText } from "../core/net/http.ts";
import type { SpotifySourceView } from "../ipc/protocol.ts";
import type { Playable } from "../providers/types.ts";
import {
  type SpotifyDevice,
  SpotifyPlaybackError,
  type SpotifyPlayerApi,
  type SpotifySource,
} from "./engine/spotify.ts";

/**
 * Spotify as a source (PLAN §6.4): picks the device a Spotify track plays on. Errors say what the user can do about
 * them; the resolver shows them and falls back to another source meanwhile.
 */

export interface SpotifySourceOptions {
  /** `sources.spotify`, changed in place by `config.set` (then `reset`). */
  config: Config["sources"]["spotify"];
  /** Null when not logged in to spotify-api. */
  api: () => SpotifyPlayerApi | null;
  /** Starts wv's librespot device if needed and returns its name; null unless set up. */
  librespot: { ensure(): Promise<string> } | null;
  log: Logger;
  now?: () => number;
  /** Test seam for waiting on librespot's device. */
  sleep?: (ms: number) => Promise<void>;
}

/** Devices come and go rarely; a stale list is corrected by refetching when it doesn't have what's needed. */
const DEVICES_TTL_MS = 30_000;
/** librespot takes a moment to register with Spotify after it starts. */
const LIBRESPOT_APPEAR_MS = 6_000;
const LIBRESPOT_POLL_MS = 500;

const LOGIN_HINT = "log in with `wv login spotify --api`";

export class SpotifySourceService implements SpotifySource {
  readonly #o: SpotifySourceOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #devices: { at: number; list: SpotifyDevice[] } | null = null;
  /** Why Spotify last refused to play, until it plays again: a device being online doesn't show it. */
  #refused: SpotifyPlaybackError | null = null;
  /** The name librespot's device last reported. */
  #librespotName: string | null = null;

  constructor(opts: SpotifySourceOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => Bun.sleep(ms));
  }

  enabled(): boolean {
    return this.#o.config.enabled;
  }

  /** The config or the login changed: forget the device list. */
  reset(): void {
    this.#devices = null;
    this.#refused = null;
  }

  report(failure: SpotifyPlaybackError | null): void {
    this.#refused = failure;
  }

  async playable(trackId: string): Promise<Extract<Playable, { kind: "connect" }>> {
    const api = this.#api();
    const device =
      this.#o.config.engine === "librespot"
        ? await this.#librespotDevice(api)
        : await this.#connectDevice(api);
    return { kind: "connect", uri: `spotify:track:${trackId}`, deviceId: device.id };
  }

  async view(): Promise<SpotifySourceView> {
    const { enabled, engine } = this.#o.config;
    const api = this.#o.api();
    if (!api)
      return {
        enabled,
        engine,
        problem: enabled ? `Not logged in to the Spotify Web API: ${LOGIN_HINT}` : null,
        devices: [],
      };
    let list: SpotifyDevice[];
    try {
      list = await this.#list(api, false);
    } catch (e) {
      return { enabled, engine, problem: errorText(e), devices: [] };
    }
    let selected: SpotifyDevice | null = null;
    let problem: string | null = null;
    if (engine === "librespot") {
      const name = this.#librespotName;
      selected = name === null ? null : (list.find((d) => d.name === name) ?? null);
      if (!this.#o.librespot) problem = "librespot isn't available: install librespot 0.8 or newer";
    } else {
      try {
        selected = this.#choose(list);
      } catch (e) {
        problem = errorText(e);
      }
    }
    // An offline device may be back by now; the list above knows better.
    if (this.#refused && this.#refused.reason !== "no-device") problem ??= this.#refused.message;
    if (!enabled) problem = null;
    return {
      enabled,
      engine,
      problem,
      devices: list.map((d) => ({
        name: d.name,
        type: d.type,
        active: d.active,
        restricted: d.restricted,
        selected: d === selected,
      })),
    };
  }

  #api(): SpotifyPlayerApi {
    const api = this.#o.api();
    if (!api)
      throw new SpotifyPlaybackError(
        "auth",
        `Spotify playback needs the Web API login: ${LOGIN_HINT}`,
      );
    return api;
  }

  async #list(api: SpotifyPlayerApi, fresh: boolean): Promise<SpotifyDevice[]> {
    const c = this.#devices;
    if (!fresh && c && this.#now() - c.at < DEVICES_TTL_MS) return c.list;
    const list = await api.devices();
    this.#devices = { at: this.#now(), list };
    return list;
  }

  async #connectDevice(api: SpotifyPlayerApi): Promise<SpotifyDevice> {
    const cached = this.#devices !== null && this.#now() - this.#devices.at < DEVICES_TTL_MS;
    try {
      return this.#choose(await this.#list(api, false));
    } catch (e) {
      // The cached list may predate the device coming online.
      if (!cached || !(e instanceof SpotifyPlaybackError)) throw e;
      return this.#choose(await this.#list(api, true));
    }
  }

  /** `sources.spotify.device` by name, else the active device, else a computer, else any; never a restricted one. */
  #choose(list: SpotifyDevice[]): SpotifyDevice {
    const wanted = this.#o.config.device.trim();
    if (wanted) {
      const d = list.find((x) => x.name.toLowerCase() === wanted.toLowerCase());
      if (!d) {
        throw new SpotifyPlaybackError(
          "no-device",
          `Spotify device "${wanted}" isn't online: open Spotify there, or change sources.spotify.device`,
        );
      }
      if (d.restricted) throw restricted(d);
      return d;
    }
    const usable = list.filter((d) => !d.restricted);
    const d =
      usable.find((x) => x.active) ??
      usable.find((x) => x.type.toLowerCase() === "computer") ??
      usable[0];
    if (d) return d;
    const r = list[0];
    if (r) throw restricted(r);
    throw new SpotifyPlaybackError(
      "no-device",
      "No Spotify device is online: open Spotify on this computer or your phone",
    );
  }

  async #librespotDevice(api: SpotifyPlayerApi): Promise<SpotifyDevice> {
    const librespot = this.#o.librespot;
    if (!librespot) {
      throw new SpotifyPlaybackError(
        "unavailable",
        'librespot isn\'t available: install librespot 0.8 or newer, or set sources.spotify.engine = "spotify-connect"',
      );
    }
    let name: string;
    try {
      name = await librespot.ensure();
    } catch (e) {
      if (e instanceof SpotifyPlaybackError) throw e;
      throw new SpotifyPlaybackError("unavailable", `librespot doesn't run: ${errorText(e)}`);
    }
    this.#librespotName = name;
    const deadline = this.#now() + LIBRESPOT_APPEAR_MS;
    for (let fresh = false; ; fresh = true) {
      const d = (await this.#list(api, fresh)).find((x) => x.name === name);
      if (d) {
        if (d.restricted) throw restricted(d);
        return d;
      }
      if (this.#now() >= deadline) break;
      await this.#sleep(LIBRESPOT_POLL_MS);
    }
    throw new SpotifyPlaybackError(
      "no-device",
      `librespot runs but Spotify doesn't list its device "${name}": check librespot's Spotify login`,
    );
  }
}

function restricted(d: SpotifyDevice): SpotifyPlaybackError {
  return new SpotifyPlaybackError(
    "restricted",
    `Spotify device "${d.name}" doesn't allow remote control: choose another one with sources.spotify.device`,
  );
}
