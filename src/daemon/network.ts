import type { Logger } from "../core/log.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { NetworkView } from "../ipc/protocol.ts";

/**
 * Whether the internet can be reached (PLAN §23). Nothing polls while things work: a stream or lookup that failed in a
 * way that could be the network asks for one probe of a host wv talks to anyway, and only an unanswered probe means
 * offline (one service being down doesn't). Offline, the probe repeats with backoff until it answers.
 */

/** YouTube answers it with an empty 204; a captive portal answers with its login page or a redirect. */
const PROBE_URL = "https://www.youtube.com/generate_204";
const PROBE_TIMEOUT_MS = 5000;
const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** A probe that answered vouches for the network this long, so a burst of failures asks once. */
const PROBE_FRESH_MS = 5000;
/** The failures that raised the suspicion happened before the probe: an outage counts from this much earlier. */
const OUTAGE_LOOKBACK_MS = 60_000;

export interface NetworkTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realTimers: NetworkTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // A pending probe must not keep the daemon alive on its own.
    t.unref();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as Timer),
};

/**
 * `since`: when the outage that just ended (or began) started, epoch ms. Whatever was learned from failures after it
 * (cooldowns, dead sources) may be the outage's doing.
 */
export type NetworkListener = (online: boolean, since: number) => void;

export interface NetworkMonitorOptions {
  log: Logger;
  /** Broadcasts `network.changed`. */
  emit: (view: NetworkView) => void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  timers?: NetworkTimers;
}

/** What callers of the monitor use; tests pass fakes. */
export type Network = Pick<NetworkMonitor, "online" | "suspect" | "onChange">;

export class NetworkMonitor {
  readonly #o: NetworkMonitorOptions;
  readonly #now: () => number;
  readonly #timers: NetworkTimers;
  readonly #listeners = new Set<NetworkListener>();
  #online = true;
  #started = false;
  #closed = false;
  #probe: Promise<boolean> | null = null;
  #abort: AbortController | null = null;
  /** When a probe last answered. */
  #answeredAt = -Infinity;
  #outageSince = 0;
  #retry: unknown = null;
  #retryMs = RETRY_MIN_MS;

  constructor(opts: NetworkMonitorOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#timers = opts.timers ?? realTimers;
  }

  get online(): boolean {
    return this.#online;
  }

  status(): NetworkView {
    return { online: this.#online };
  }

  /** Called on every change; returns the unsubscribe. */
  onChange(fn: NetworkListener): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Suspicions count from now on (before, the daemon is still wiring itself up). */
  start(): void {
    this.#started = true;
  }

  close(): void {
    this.#closed = true;
    this.#timers.clearTimeout(this.#retry);
    this.#retry = null;
    this.#abort?.abort();
    this.#listeners.clear();
  }

  /**
   * Something failed in a way that could be the network. Resolves to whether the internet is reachable: at once when
   * already known, else after one probe (concurrent suspicions share it).
   */
  suspect(error: unknown): Promise<boolean> {
    if (!this.#started || this.#closed) return Promise.resolve(this.#online);
    if (!this.#online) return Promise.resolve(false);
    if (this.#probe) return this.#probe;
    const startedAt = this.#now();
    if (startedAt - this.#answeredAt < PROBE_FRESH_MS) return Promise.resolve(true);
    this.#o.log.debug("checking the internet connection", {
      error: error instanceof Error ? error.message : String(error),
    });
    this.#probe = this.#probeOnce().then((ok) => {
      this.#probe = null;
      if (this.#closed) return ok;
      if (!ok) this.#wentOffline(startedAt);
      return ok;
    });
    return this.#probe;
  }

  async #probeOnce(): Promise<boolean> {
    const abort = new AbortController();
    this.#abort = abort;
    const timer = this.#timers.setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await (this.#o.fetch ?? fetch)(PROBE_URL, {
        redirect: "manual",
        signal: abort.signal,
        headers: { "cache-control": "no-cache" },
      });
      void res.body?.cancel().catch(() => {});
      const ok = res.status === 204;
      if (ok) this.#answeredAt = this.#now();
      else this.#o.log.debug("network probe got another answer", { status: res.status });
      return ok;
    } catch (e) {
      this.#o.log.debug("network probe failed", {
        error: e instanceof Error ? e.message : String(e),
      });
      return false;
    } finally {
      this.#timers.clearTimeout(timer);
      if (this.#abort === abort) this.#abort = null;
    }
  }

  #wentOffline(probedAt: number): void {
    this.#online = false;
    this.#outageSince = probedAt - OUTAGE_LOOKBACK_MS;
    this.#retryMs = RETRY_MIN_MS;
    this.#o.log.warn("no internet connection; playing local files only");
    this.#changed();
    this.#scheduleRetry();
  }

  #scheduleRetry(): void {
    if (this.#closed) return;
    this.#retry = this.#timers.setTimeout(() => {
      this.#retry = null;
      void this.#probeOnce().then((ok) => {
        if (this.#closed) return;
        if (!ok) {
          this.#retryMs = Math.min(this.#retryMs * 2, RETRY_MAX_MS);
          this.#scheduleRetry();
          return;
        }
        this.#online = true;
        this.#o.log.info("internet connection is back", {
          seconds: Math.round((this.#now() - this.#outageSince - OUTAGE_LOOKBACK_MS) / 1000),
        });
        this.#changed();
      });
    }, this.#retryMs);
  }

  #changed(): void {
    this.#o.emit(this.status());
    for (const fn of this.#listeners) {
      try {
        fn(this.#online, this.#outageSince);
      } catch (e) {
        this.#o.log.error("network change handler failed", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }
}

/** A track (or download) that needs the internet while there's none. Not about the track: nothing is learned from it. */
export function offlineError(title?: string): RpcError {
  return new RpcError(
    RpcCode.PROVIDER_ERROR,
    title ? `no internet connection, and "${title}" has no local file` : "no internet connection",
    { scope: "network" },
  );
}

export function isOfflineError(e: unknown): boolean {
  return (
    e instanceof RpcError &&
    e.code === RpcCode.PROVIDER_ERROR &&
    (e.data as { scope?: unknown } | undefined)?.scope === "network"
  );
}
