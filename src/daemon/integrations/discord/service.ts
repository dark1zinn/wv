import type { Logger } from "../../../core/log.ts";
import type { DiscordView } from "../../../ipc/protocol.ts";
import type { PlaybackChange, PlaybackHub, TrackFacts } from "../hub.ts";
import {
  buildActivity,
  type DiscordActivity,
  type DiscordConfig,
  sameActivity,
} from "./activity.ts";
import { DiscordIpc, findSockets, socketDirs } from "./ipc.ts";

/**
 * Discord Rich Presence (PLAN §19): follows the hub, keeps one connection to the local Discord client and sends the
 * activity only when what Discord shows would change. Nothing here can affect playback: every failure ends in
 * "searching" and a retry.
 */

/** The "wv" application in the Developer Portal; `discord.client_id` overrides it. */
export const DEFAULT_CLIENT_ID = "1584723785737707676";

export interface DiscordTiming {
  /** A track loading sends a burst of state events: wait this long so it sends once, with the final start time. */
  coalesceMs: number;
  /** Discord's own limit: `bucketSize` updates per `bucketWindowMs`. */
  bucketSize: number;
  bucketWindowMs: number;
  /** Reconnect backoff when Discord isn't there (doubling). */
  backoffMinMs: number;
  backoffMaxMs: number;
  /** How often the socket directories are listed while waiting, to notice Discord starting before the backoff ends. */
  pollMs: number;
  /** For the handshake and each SET_ACTIVITY reply. */
  replyTimeoutMs: number;
  /** close() clearing the activity and disconnecting, together. */
  closeMs: number;
}

const TIMING: DiscordTiming = {
  coalesceMs: 150,
  bucketSize: 5,
  bucketWindowMs: 20_000,
  backoffMinMs: 5000,
  backoffMaxMs: 60_000,
  pollMs: 2000,
  replyTimeoutMs: 5000,
  closeMs: 1000,
};

/** The hub's part the service uses. */
export type DiscordHub = Pick<PlaybackHub, "onPlayback" | "snapshot" | "facts">;

export interface DiscordServiceOptions {
  hub: DiscordHub;
  /** Live: config.ts assigns into it, then `configChanged` is called. */
  config: DiscordConfig;
  log: Logger;
  /** Private mode, kept across restarts. */
  private: { get(): boolean; set(on: boolean): void };
  /** `discord.enabled` through config.set, which calls `configChanged` back. */
  setEnabled(on: boolean): Promise<void>;
  emit(view: DiscordView): void;
  /** Where to look for the socket; tests point it at a temp dir. Default: from `env`. */
  dirs?: string[];
  env?: Record<string, string | undefined>;
  /** Wall clock for the activity timestamps. */
  now?: () => number;
  timing?: Partial<DiscordTiming>;
}

type ConnState = "searching" | "connected";

/** How long `set` waits for Discord to take the change before it answers. */
const SET_WAIT_MS = 1000;

export class DiscordService {
  readonly #o: DiscordServiceOptions;
  readonly #t: DiscordTiming;
  readonly #now: () => number;
  #started = false;
  #closing: Promise<void> | null = null;
  #unsubscribe: (() => void) | null = null;

  #conn: DiscordIpc | null = null;
  #connecting = false;
  /** Bumped by every disconnect: a connect attempt that finishes after one is dropped. */
  #gen = 0;
  #connectedAt = 0;
  #backoff: number;
  #retryTimer: Timer | undefined;
  #pollTimer: Timer | undefined;
  /** The sockets present when the last attempt failed: a change means Discord (re)started. */
  #failedSockets = "";

  /** What Discord shows (as far as it told us). */
  #shown: DiscordActivity | null = null;
  /** The last activity sent, accepted or not: never send it twice. */
  #sent: DiscordActivity | null = null;
  #sending = false;
  #flushTimer: Timer | undefined;
  #flushAt = 0;
  #tokens: number;
  #tokensAt: number;

  #lastView = "";
  #logged = "";
  #loggedError = "";

  constructor(opts: DiscordServiceOptions) {
    this.#o = opts;
    this.#t = { ...TIMING, ...opts.timing };
    this.#now = opts.now ?? Date.now;
    this.#backoff = this.#t.backoffMinMs;
    this.#tokens = this.#t.bucketSize;
    this.#tokensAt = performance.now();
  }

  start(): void {
    if (this.#started || this.#closing) return;
    this.#started = true;
    this.#unsubscribe = this.#o.hub.onPlayback((_s, change) => this.#onPlayback(change));
    this.#ensure();
    this.#emit();
  }

  /** Clears the activity, then disconnects; bounded by `closeMs`. Idempotent. */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.#started = false;
      this.#unsubscribe?.();
      this.#unsubscribe = null;
      await this.#disconnect(true);
    })();
    return this.#closing;
  }

  status(): DiscordView {
    const state = this.#state();
    return {
      enabled: this.#o.config.enabled,
      private: this.#private(),
      state,
      activity:
        state === "connected" && this.#shown
          ? { details: this.#shown.details, state: this.#shown.state ?? "" }
          : null,
    };
  }

  async set(p: { enabled?: boolean; private?: boolean }): Promise<DiscordView> {
    if (p.private !== undefined && p.private !== this.#private()) {
      this.#o.private.set(p.private);
      this.#o.log.info(p.private ? "discord private mode on" : "discord private mode off");
      // Tell Discord first, so the reply says what is shown now rather than what was.
      clearTimeout(this.#flushTimer);
      await within(this.#flush(), SET_WAIT_MS);
    }
    if (p.enabled !== undefined && p.enabled !== this.#o.config.enabled)
      await this.#o.setEnabled(p.enabled);
    this.#emit();
    return this.status();
  }

  configChanged(key: string): void {
    if (!this.#started) return;
    if (key === "discord.enabled") {
      this.#backoff = this.#t.backoffMinMs;
      if (this.#o.config.enabled) this.#ensure();
      else void this.#disconnect(true);
    } else if (key === "discord.client_id") {
      // Another application: reconnect at once.
      this.#backoff = this.#t.backoffMinMs;
      void this.#disconnect(true).then(() => this.#ensure());
    } else this.#schedule(0);
    this.#emit();
  }

  #private(): boolean {
    return this.#o.private.get();
  }

  #state(): DiscordView["state"] {
    if (!this.#o.config.enabled) return "off";
    if (this.#private()) return "private";
    return this.#conn ? "connected" : "searching";
  }

  #emit(): void {
    const view = this.status();
    const json = JSON.stringify(view);
    if (json === this.#lastView) return;
    this.#lastView = json;
    this.#o.emit(view);
  }

  /** Logs only when the connection state changes: Discord being closed for hours is one line. */
  #logState(state: ConnState, msg: string, fields?: Record<string, unknown>): void {
    if (this.#logged === state) return;
    this.#logged = state;
    this.#o.log.info(msg, fields);
  }

  // --- Connection ---

  #ensure(): void {
    if (!this.#started || !this.#o.config.enabled || this.#conn || this.#connecting) return;
    void this.#attempt();
  }

  async #attempt(): Promise<void> {
    this.#clearRetry();
    this.#connecting = true;
    const gen = this.#gen;
    const sockets = findSockets(this.#dirs());
    const clientId = this.#o.config.client_id.trim() || DEFAULT_CLIENT_ID;
    let conn: DiscordIpc | null = null;
    let error: unknown = null;
    for (const { path } of sockets) {
      try {
        conn = await DiscordIpc.connect({
          path,
          clientId,
          timeoutMs: this.#t.replyTimeoutMs,
          onClose: (reason) => this.#lost(conn, reason),
        });
        break;
      } catch (e) {
        error = e;
      }
    }
    this.#connecting = false;
    if (conn?.closed) conn = null; // Dropped between READY and here.
    if (gen !== this.#gen || !this.#started || !this.#o.config.enabled) {
      void conn?.close();
      if (this.#started) this.#ensure();
      return;
    }
    if (!conn) {
      this.#failedSockets = signature(sockets);
      this.#logState(
        "searching",
        sockets.length === 0 ? "Discord isn't running; waiting for it" : "Discord doesn't answer",
        error ? { error } : undefined,
      );
      this.#retryLater();
      this.#emit();
      return;
    }
    this.#stopPolling();
    this.#conn = conn;
    this.#connectedAt = performance.now();
    this.#shown = null;
    this.#sent = null;
    this.#loggedError = "";
    this.#logState("connected", "connected to Discord");
    this.#emit();
    // Discord forgets the activity with the connection: send the current one now.
    this.#schedule(0);
  }

  /** The connection ended without us closing it (Discord quit or restarts). */
  #lost(conn: DiscordIpc | null, reason: string): void {
    if (!conn || conn !== this.#conn) return;
    this.#conn = null;
    this.#shown = null;
    this.#sent = null;
    this.#gen++;
    // A connection that lasted resets the backoff; one that drops right after READY keeps backing off.
    if (performance.now() - this.#connectedAt >= this.#t.backoffMaxMs)
      this.#backoff = this.#t.backoffMinMs;
    this.#failedSockets = signature(findSockets(this.#dirs()));
    this.#logState("searching", "Discord connection lost; waiting for it", { reason });
    this.#retryLater();
    this.#emit();
  }

  #retryLater(): void {
    if (!this.#started || !this.#o.config.enabled) return;
    this.#clearRetry();
    this.#retryTimer = unref(setTimeout(() => this.#ensure(), this.#backoff));
    this.#backoff = Math.min(this.#backoff * 2, this.#t.backoffMaxMs);
    this.#pollTimer ??= unref(setInterval(() => this.#poll(), this.#t.pollMs));
  }

  /** Discord (re)started when its socket appeared or was made anew: connect now instead of after the backoff. */
  #poll(): void {
    if (this.#conn || this.#connecting) return;
    const now = signature(findSockets(this.#dirs()));
    if (now === this.#failedSockets || now === "") {
      this.#failedSockets = now;
      return;
    }
    this.#ensure();
  }

  #dirs(): string[] {
    return this.#o.dirs ?? socketDirs(this.#o.env ?? process.env);
  }

  #clearRetry(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
  }

  #stopPolling(): void {
    clearInterval(this.#pollTimer);
    this.#pollTimer = undefined;
  }

  /** Stops trying; with `clear`, empties the presence first (bounded) so it doesn't linger until Discord notices. */
  async #disconnect(clear: boolean): Promise<void> {
    this.#gen++;
    this.#clearRetry();
    this.#stopPolling();
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const conn = this.#conn;
    const shown = this.#sent !== null;
    this.#conn = null;
    this.#shown = null;
    this.#sent = null;
    this.#logged = "";
    if (this.#started) this.#emit();
    if (!conn) return;
    const deadline = performance.now() + this.#t.closeMs;
    if (clear && shown)
      await within(
        conn.setActivity(null).catch(() => {}),
        this.#t.closeMs / 2,
      );
    await conn.close(Math.max(0, deadline - performance.now()));
  }

  // --- Sending ---

  #onPlayback(change: PlaybackChange): void {
    // Volume, shuffle and identical snapshots of a loading track: a pending flush reads the latest state anyway.
    if (!change.track && !change.status && change.jumpMs === 0) return;
    this.#schedule(this.#t.coalesceMs);
  }

  /** Flushes after `delay`, or sooner when a flush is already due earlier. */
  #schedule(delay: number): void {
    if (!this.#conn) return;
    const at = performance.now() + delay;
    if (this.#flushTimer) {
      if (this.#flushAt <= at) return;
      clearTimeout(this.#flushTimer);
    }
    this.#flushAt = at;
    this.#flushTimer = unref(setTimeout(() => this.#flush(), delay));
  }

  #desired(): DiscordActivity | null {
    if (this.#private()) return null;
    const { hub, config } = this.#o;
    const s = hub.snapshot();
    let facts: TrackFacts | null = null;
    if (s.track) {
      try {
        facts = hub.facts(s.track.id);
      } catch (e) {
        this.#o.log.debug("discord: track facts failed", { error: e });
      }
    }
    return buildActivity(s, facts, config, this.#now());
  }

  async #flush(): Promise<void> {
    this.#flushTimer = undefined;
    const conn = this.#conn;
    if (!conn || this.#sending) return;
    const want = this.#desired();
    if (sameActivity(want, this.#sent)) return;

    // Token bucket; the last token is kept for clearing, so pausing right after a run of skips still clears at once.
    const rate = this.#t.bucketSize / this.#t.bucketWindowMs;
    const now = performance.now();
    this.#tokens = Math.min(this.#t.bucketSize, this.#tokens + (now - this.#tokensAt) * rate);
    this.#tokensAt = now;
    const need = want === null ? 1 : 2;
    if (this.#tokens < need) {
      this.#schedule(Math.ceil((need - this.#tokens) / rate));
      return;
    }
    this.#tokens -= 1;

    this.#sending = true;
    this.#sent = want;
    try {
      await conn.setActivity(want);
      if (conn === this.#conn) this.#shown = want;
      this.#loggedError = "";
    } catch (e) {
      // An ERROR reply (a field Discord didn't like): not retried until the activity changes. A lost connection
      // is handled by #lost.
      const msg = e instanceof Error ? e.message : String(e);
      if (conn === this.#conn && msg !== this.#loggedError) {
        this.#loggedError = msg;
        this.#o.log.warn("Discord refused the activity", { error: e });
      }
    } finally {
      this.#sending = false;
    }
    this.#emit();
    // Something may have changed while the reply was on its way.
    if (conn === this.#conn) this.#schedule(0);
  }
}

function signature(sockets: { path: string; ino: number }[]): string {
  return sockets.map((s) => `${s.path}:${s.ino}`).join("\n");
}

function unref<T extends Timer>(t: T): T {
  t.unref();
  return t;
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  await Promise.race([p, promise]);
  clearTimeout(timer);
}
