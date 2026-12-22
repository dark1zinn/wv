import type { Database } from "bun:sqlite";
import type { Config } from "../../core/config/schema.ts";
import type { Logger } from "../../core/log.ts";
import type { SecretStore } from "../../core/secrets.ts";
import { kvDelete, kvGet, kvSet } from "../../db/repo/kv.ts";
import type { ConfigSetView, DiscordView, Notifications } from "../../ipc/protocol.ts";
import type { ArtService } from "../art.ts";
import type { Player } from "../player.ts";
import { DiscordService } from "./discord/service.ts";
import { PlaybackHub } from "./hub.ts";
import { ListenBrainzService } from "./listenbrainz.ts";
import { MprisService } from "./mpris.ts";
import { NotifyService } from "./notify.ts";

/** Everything that shows or reports playback outside wv (PLAN §19, §20), behind one start/close/configChanged. */

export const LISTENBRAINZ_TOKEN_KEY = "integrations.listenbrainz_token";
const PRIVATE_KEY = "discord.private";
/** Cover size for notifications and desktop widgets. */
const ART_PX = 512;

export interface IntegrationsOptions {
  db: Database;
  log: Logger;
  config: Config;
  secrets: SecretStore;
  player: Player;
  art: ArtService;
  emit: (topic: "discord.changed", view: DiscordView) => void;
  /** `config.set`: writes config.toml and calls `configChanged` back. */
  setConfig: (key: string, value: unknown) => Promise<ConfigSetView>;
}

export class Integrations {
  readonly hub: PlaybackHub;
  readonly discord: DiscordService;
  readonly #o: IntegrationsOptions;
  readonly #notify: NotifyService;
  readonly #listenbrainz: ListenBrainzService;
  #mpris: MprisService | null = null;
  #started = false;

  constructor(o: IntegrationsOptions) {
    this.#o = o;
    const { db, config, log } = o;
    this.hub = new PlaybackHub({
      db,
      log: log.child({ mod: "integrations" }),
      snapshot: () => o.player.snapshot(),
    });
    this.discord = new DiscordService({
      hub: this.hub,
      config: config.discord,
      log: log.child({ mod: "discord" }),
      private: {
        get: () => kvGet(db, PRIVATE_KEY) !== null,
        set: (on) => (on ? kvSet(db, PRIVATE_KEY, "1") : kvDelete(db, PRIVATE_KEY)),
      },
      setEnabled: async (on) => void (await o.setConfig("discord.enabled", on)),
      emit: (view) => o.emit("discord.changed", view),
    });
    this.#notify = new NotifyService({
      hub: this.hub,
      config: config.integrations,
      log: log.child({ mod: "notify" }),
      art: (id) => this.#artPath(id),
    });
    this.#listenbrainz = new ListenBrainzService({
      hub: this.hub,
      secrets: o.secrets,
      log: log.child({ mod: "listenbrainz" }),
      db,
    });
  }

  start(): void {
    this.#started = true;
    this.discord.start();
    this.#notify.start();
    this.#listenbrainz.start();
    this.#startMpris();
    void this.#adoptToken();
  }

  async close(): Promise<void> {
    this.#started = false;
    await Promise.all([
      this.discord.close(),
      this.#notify.close(),
      this.#listenbrainz.close(),
      this.#mpris?.close(),
    ]);
    this.#mpris = null;
  }

  /** Every notification the player and the downloads send. */
  notify<T extends keyof Notifications>(topic: T, params: Notifications[T]): void {
    if (this.#started) this.hub.notify(topic, params);
  }

  async configChanged(key: string): Promise<void> {
    if (key.startsWith("discord.")) this.discord.configChanged(key);
    else if (key === "integrations.notifications") this.#notify.configChanged(key);
    else if (key === "integrations.mpris") {
      const old = this.#mpris;
      this.#mpris = null;
      await old?.close();
      this.#startMpris();
    }
  }

  /**
   * `config.set` of the token: it goes to the keyring and never into config.toml, the log or a notification
   * (PLAN §22). "" removes it. The result's `value` is the ListenBrainz user, null once removed.
   */
  async setListenBrainzToken(value: unknown): Promise<ConfigSetView> {
    const r = await this.#listenbrainz.setToken(typeof value === "string" ? value.trim() : "");
    return { key: LISTENBRAINZ_TOKEN_KEY, value: r?.user ?? null, restart: false };
  }

  /** A token typed into config.toml moves to the keyring; it stays in the file when it can't be checked now. */
  async #adoptToken(): Promise<void> {
    const token = this.#o.config.integrations.listenbrainz_token;
    if (!token) return;
    try {
      await this.#listenbrainz.setToken(token);
      await this.#o.setConfig(LISTENBRAINZ_TOKEN_KEY, "");
      this.#o.log.info("moved the ListenBrainz token from config.toml to the keyring");
    } catch (e) {
      this.#o.log.warn("the ListenBrainz token in config.toml can't be used", { error: e });
    }
  }

  #startMpris(): void {
    if (!this.#started || !this.#o.config.integrations.mpris || process.platform !== "linux")
      return;
    const { player, log } = this.#o;
    this.#mpris = new MprisService({
      hub: this.hub,
      log: log.child({ mod: "mpris" }),
      art: (id) => this.#artPath(id),
      control: {
        play: () => player.play({}),
        pause: () => player.pause(),
        playPause: () => player.toggle(),
        stop: () => player.stop(),
        next: () => player.next(),
        previous: () => player.prev(),
        seekBy: (ms) => player.seek({ deltaMs: Math.round(ms) }),
        seekTo: (ms) => player.seek({ ms: Math.max(0, Math.round(ms)) }),
        setVolume: (value) => player.volume({ value: Math.min(100, Math.max(0, value)) }),
        setShuffle: (on) => player.shuffle({ on }),
        setRepeat: (mode) => player.repeat({ mode }),
      },
    });
    this.#mpris.start();
  }

  async #artPath(trackId: number): Promise<string | null> {
    const v = await this.#o.art.get({ trackId, width: ART_PX, height: ART_PX }).catch(() => null);
    return v?.path ?? null;
  }
}
