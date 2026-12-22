import { ConfigError } from "../core/config/load.ts";
import type { Config } from "../core/config/schema.ts";
import { type ConfigWrite, writeConfigValue } from "../core/config/write.ts";
import type { Logger } from "../core/log.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { ConfigSetView, ConfigView, Notifications } from "../ipc/protocol.ts";

/**
 * Keys (exact, or a prefix ending in ".") the running daemon applies without a restart: they are read where they're
 * used (downloads, likes, autoplay), pushed to the engine (`onApply`), only matter at the next start
 * (`playback.resume_on_start`), are handled by the integrations (`discord.*`, `integrations.*`), or are only read by clients (`ui.*`, `playback.volume_step`).
 */
export const LIVE_KEYS = [
  "playback.normalize",
  "playback.gapless",
  "playback.eq.",
  "playback.autoplay",
  "playback.volume_step",
  "playback.resume_on_start",
  "likes.",
  "sync.interval",
  "ui.",
  "downloads.",
  "library.format",
  "library.template",
  "library.embed_lyrics",
  "library.auto_download_liked",
  "discord.",
  "integrations.",
  "sources.",
] as const;

/** Whether the running daemon applies `key` without a restart. */
export function appliesLive(key: string): boolean {
  return LIVE_KEYS.some((k) => (k.endsWith(".") ? key.startsWith(k) : key === k));
}

export interface ConfigServiceOptions {
  file: string;
  /** The config object the daemon's services hold; live keys are assigned into it in place. */
  config: Config;
  log: Logger;
  emit: (topic: "config.changed", params: Notifications["config.changed"]) => void;
  /** Called after a live key was assigned into `config` (push it to the engine, reschedule timers, …). */
  onApply?: (key: string) => void | Promise<void>;
}

/** `config.get` / `config.set`: config.toml edited in place, live keys applied to the running daemon. */
export class ConfigService {
  readonly #o: ConfigServiceOptions;
  /** The config as saved in config.toml, including keys that wait for a restart. */
  #saved: Config;
  /** Writes run one at a time so each one edits the file the previous one wrote. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(o: ConfigServiceOptions) {
    this.#o = o;
    this.#saved = o.config;
  }

  get(): ConfigView {
    return { config: this.#saved, path: this.#o.file };
  }

  set(key: string, value: unknown): Promise<ConfigSetView> {
    const run = this.#queue.then(() => this.#set(key, value));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #set(key: string, raw: unknown): Promise<ConfigSetView> {
    let written: ConfigWrite;
    try {
      written = await writeConfigValue(this.#o.file, key, raw);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      throw new RpcError(
        RpcCode.INVALID_PARAMS,
        e.issues.map((i) => (i.key ? `${i.key}: ${i.message}` : i.message)).join("; "),
        { issues: e.issues },
      );
    }
    this.#saved = written.config;
    const { value } = written;
    const restart = !appliesLive(key);
    if (!restart) {
      // Assign into the existing objects: services hold references to `config` and its tables.
      const parts = key.split(".");
      let table = this.#o.config as unknown as Record<string, unknown>;
      for (const p of parts.slice(0, -1)) table = table[p] as Record<string, unknown>;
      table[parts.at(-1) as string] = value;
      try {
        await this.#o.onApply?.(key);
      } catch (e) {
        this.#o.log.warn("applying a config change failed", { key, error: e });
      }
    }
    this.#o.log.info("config set", { key, restart });
    this.#o.emit("config.changed", { key, value });
    return { key, value, restart };
  }
}
