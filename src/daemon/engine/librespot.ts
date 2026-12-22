import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../../core/log.ts";
import { detectDistro, installHint, readOsRelease } from "../../tools/install-hints.ts";
import {
  AUTHENTICATED,
  LIBRESPOT_LOGIN_HINT,
  type LibrespotBinary,
  librespotExit,
  librespotLoggedIn,
  librespotTooOld,
  logMessage,
  MIN_LIBRESPOT,
} from "../../tools/librespot.ts";
import { SpotifyPlaybackError, type SpotifyEngine } from "./spotify.ts";
import {
  SpotifyConnectEngine,
  type SpotifyConnectEngineOptions,
  type SpotifyDeviceEvent,
} from "./spotify-connect.ts";

/**
 * The `librespot` engine (PLAN §6.4): wv runs the system librespot as a private Connect device and drives it through
 * the Web API like any other device. librespot reports what it plays through `--onevent`, which reaches the daemon as
 * the `librespot.event` RPC.
 */

export interface LibrespotChild {
  pid: number;
  exited: Promise<number | null>;
  kill(signal: NodeJS.Signals): void;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}

export interface LibrespotProcessOptions {
  binary: () => Promise<LibrespotBinary | null>;
  /** Credentials (from `wv login spotify --librespot`) and volume; made 0700. */
  systemCacheDir: string;
  /** Audio cache. */
  cacheDir: string;
  /** Private per-user dir for the event hook wrapper and the pid file. */
  runtimeDir: string;
  /** argv of the event hook; it gets the daemon socket as its last argument. */
  hook: string[];
  /** The daemon socket the hook reports to. */
  socket: string;
  /** Connect device name. */
  deviceName?: string;
  log: Logger;
  /** Test seam: how librespot gets started. */
  spawn?: (argv: string[]) => LibrespotChild;
  /** Monotonic ms, for telling quick crashes from healthy runs. */
  now?: () => number;
  /** Install command shown when librespot is missing or too old; default from /etc/os-release. */
  installHint?: () => Promise<string>;
  /** How long librespot may take to log in. Default 30 s. */
  readyTimeoutMs?: number;
  /**
   * librespot reports a free account only after it logged in (session.rs `check_catalogue`, then exits); a session
   * that survives this long counts as up. Default 1500 ms.
   */
  settleMs?: number;
  /** Restart backoff after a crash, doubling. Default 1 s → 16 s. */
  backoff?: { minMs: number; maxMs: number };
  /** Consecutive quick failures after which wv stops restarting librespot. Default 5. */
  maxQuickFailures?: number;
}

interface Run {
  child: LibrespotChild;
  startedAt: number;
  /** Logged in and survived the settle time. */
  ready: boolean;
  /** Last output lines, for explaining an exit. */
  lines: string[];
  authenticated: PromiseWithResolvers<void>;
  /** Both pipes read to the end. */
  drained: Promise<void>;
}

const KEEP_LINES = 40;
/** A run that lived this long wasn't a quick failure. */
const HEALTHY_AFTER_MS = 60_000;
const STOP_TIMEOUT_MS = 2000;
const ORPHAN_TIMEOUT_MS = 1000;
const DRAIN_TIMEOUT_MS = 500;
/** librespot's volume is a u16 (player_event_handler.rs `VOLUME`). */
const MAX_VOLUME = 65535;

function defaultSpawn(argv: string[]): LibrespotChild {
  const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return {
    pid: p.pid,
    exited: p.exited,
    kill: (s) => p.kill(s),
    stdout: p.stdout,
    stderr: p.stderr,
  };
}

function shQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

function timer(ms: number): { done: Promise<void>; cancel(): void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  const t = setTimeout(resolve, ms);
  return {
    done: promise,
    cancel: () => {
      clearTimeout(t);
      resolve();
    },
  };
}

/** librespot's `--onevent` variables → what the Connect engine understands; null for events it doesn't need. */
export class LibrespotEventMapper {
  /** From `track_changed`, the only event carrying the URI and duration. */
  private track: { id: string; uri: string; durationMs: number | null } | null = null;

  map(event: string, vars: Record<string, string>): SpotifyDeviceEvent | null {
    const id = vars.TRACK_ID || null;
    const known = id !== null && this.track?.id === id ? this.track : null;
    const uri = id === null ? null : (known?.uri ?? `spotify:track:${id}`);
    const positionMs = int(vars.POSITION_MS);
    switch (event) {
      case "track_changed":
        if (id)
          this.track = {
            id,
            uri: vars.URI || `spotify:track:${id}`,
            durationMs: int(vars.DURATION_MS),
          };
        return null;
      case "playing":
      case "paused":
        if (positionMs === null) return null;
        return {
          type: event,
          uri,
          positionMs,
          ...(known ? { durationMs: known.durationMs } : {}),
        };
      case "seeked":
      case "position_correction":
        return positionMs === null ? null : { type: "seeked", positionMs, uri };
      case "end_of_track":
        return { type: "ended", uri };
      case "unavailable":
        return { type: "unavailable", uri };
      case "volume_changed": {
        const v = int(vars.VOLUME);
        return v === null ? null : { type: "volume", percent: Math.round((v * 100) / MAX_VOLUME) };
      }
      case "session_disconnected":
        return { type: "lost", error: "librespot's Spotify session ended" };
      default:
        return null;
    }
  }
}

function int(s: string | undefined): number | null {
  if (!s || !/^\d+$/.test(s)) return null;
  return Number.parseInt(s, 10);
}

/**
 * The managed librespot process. Started on first use (`ensure`), restarted after a crash with backoff, and given up
 * on after repeated quick failures.
 */
export class LibrespotProcess {
  readonly deviceName: string;
  private readonly spawnFn: (argv: string[]) => LibrespotChild;
  private readonly now: () => number;
  private readonly listeners = new Set<(e: SpotifyDeviceEvent) => void>();
  private readonly mapper = new LibrespotEventMapper();
  private run: Run | null = null;
  private starting: Promise<string> | null = null;
  private stopping = false;
  private quickFailures = 0;
  private gaveUp = false;
  private restarting = false;
  private wakeBackoff: (() => void) | null = null;
  /** Fallback dir for the hook wrapper when runtimeDir contains whitespace. */
  private hookDir: string | null = null;

  constructor(private readonly opts: LibrespotProcessOptions) {
    this.deviceName = opts.deviceName ?? "wv";
    this.spawnFn = opts.spawn ?? defaultSpawn;
    this.now = opts.now ?? (() => performance.now());
  }

  get pid(): number | undefined {
    return this.run?.child.pid;
  }

  private get pidFile(): string {
    return join(this.opts.runtimeDir, "librespot.pid");
  }

  /**
   * Starts librespot unless it runs, and resolves with the device name once its session is up. Throws a
   * SpotifyPlaybackError: `unavailable` (missing, too old, won't start), `auth` (not logged in), `premium`.
   */
  ensure(): Promise<string> {
    if (this.run?.ready) return Promise.resolve(this.deviceName);
    this.stopping = false;
    if (this.gaveUp) {
      // The user asked again: a fresh round of attempts.
      this.gaveUp = false;
      this.quickFailures = 0;
    }
    // A pending crash restart has nothing left to do once this attempt runs.
    this.wakeBackoff?.();
    this.starting ??= this.launch().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** Device events from librespot; a crash arrives as `lost`. */
  on(listener: (e: SpotifyDeviceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** One `--onevent` call (the `librespot.event` RPC). */
  onEvent(event: string, vars: Record<string, string>): void {
    const e = this.mapper.map(event, vars);
    if (e) this.emit(e);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.wakeBackoff?.();
    if (this.hookDir) {
      rmSync(this.hookDir, { recursive: true, force: true });
      this.hookDir = null;
    }
    const run = this.run;
    if (!run) return;
    run.child.kill("SIGTERM");
    const t = timer(STOP_TIMEOUT_MS);
    const exited = await Promise.race([
      run.child.exited.then(() => true),
      t.done.then(() => false),
    ]);
    t.cancel();
    if (!exited) {
      run.child.kill("SIGKILL");
      await run.child.exited;
    }
    if (this.run === run) this.run = null;
    rmSync(this.pidFile, { force: true });
  }

  private emit(e: SpotifyDeviceEvent): void {
    for (const l of this.listeners) l(e);
  }

  private async hint(): Promise<string> {
    return this.opts.installHint
      ? this.opts.installHint()
      : installHint("librespot", detectDistro(await readOsRelease()));
  }

  private async launch(): Promise<string> {
    const bin = await this.opts.binary();
    if (!bin) {
      throw new SpotifyPlaybackError(
        "unavailable",
        `librespot isn't installed; ${await this.hint()}`,
      );
    }
    if (librespotTooOld(bin.version)) {
      throw new SpotifyPlaybackError(
        "unavailable",
        `librespot ${bin.version} is too old (wv needs ${MIN_LIBRESPOT} or newer); ${await this.hint()}`,
      );
    }
    if (!librespotLoggedIn(this.opts.systemCacheDir)) {
      throw new SpotifyPlaybackError(
        "auth",
        `librespot isn't logged in to Spotify; ${LIBRESPOT_LOGIN_HINT}`,
      );
    }
    await this.killOrphan();
    mkdirSync(this.opts.runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.opts.systemCacheDir, { recursive: true, mode: 0o700 });
    chmodSync(this.opts.systemCacheDir, 0o700);
    mkdirSync(this.opts.cacheDir, { recursive: true });
    const argv = [
      bin.path,
      "--name",
      this.deviceName,
      "--device-type",
      "computer",
      "--disable-discovery",
      "--system-cache",
      this.opts.systemCacheDir,
      "--cache",
      this.opts.cacheDir,
      "--cache-size-limit",
      "1G",
      "--bitrate",
      "320",
      "--autoplay",
      "off",
      "--onevent",
      this.writeHook(),
    ];
    const child = this.spawnFn(argv);
    const run: Run = {
      child,
      startedAt: this.now(),
      ready: false,
      lines: [],
      authenticated: Promise.withResolvers<void>(),
      drained: Promise.resolve(),
    };
    run.drained = Promise.all([this.pump(child.stdout, run), this.pump(child.stderr, run)]).then(
      () => {},
    );
    this.run = run;
    writeFileSync(this.pidFile, `${child.pid}\n`, { mode: 0o600 });
    void child.exited.then((code) => this.exited(run, code));
    this.opts.log.info("librespot started", { pid: child.pid, version: bin.version });

    const exit = child.exited.then(() => "exit" as const);
    const ready = timer(this.opts.readyTimeoutMs ?? 30_000);
    const first = await Promise.race([
      run.authenticated.promise.then(() => "auth" as const),
      exit,
      ready.done.then(() => "timeout" as const),
    ]);
    ready.cancel();
    if (first === "timeout") {
      child.kill("SIGKILL");
      throw new SpotifyPlaybackError("unavailable", "librespot didn't connect to Spotify in time");
    }
    if (first === "auth") {
      const settle = timer(this.opts.settleMs ?? 1500);
      const second = await Promise.race([exit, settle.done.then(() => "up" as const)]);
      settle.cancel();
      if (second === "up" && this.run === run && !this.stopping) {
        run.ready = true;
        return this.deviceName;
      }
    }
    if (this.stopping) throw new SpotifyPlaybackError("unavailable", "librespot was stopped");
    await this.drain(run);
    const why = librespotExit(run.lines, await child.exited);
    throw new SpotifyPlaybackError(why.reason, why.message);
  }

  private async drain(run: Run): Promise<void> {
    const t = timer(DRAIN_TIMEOUT_MS);
    await Promise.race([run.drained, t.done]);
    t.cancel();
  }

  private async pump(stream: ReadableStream<Uint8Array>, run: Run): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    const line = (l: string) => {
      if (l.trim() === "") return;
      run.lines.push(l);
      if (run.lines.length > KEEP_LINES) run.lines.shift();
      if (AUTHENTICATED.test(l)) run.authenticated.resolve();
      if (/ (WARN|ERROR) /.test(l)) this.opts.log.debug("librespot", { line: logMessage(l) });
    };
    for await (const chunk of stream) {
      buf += decoder.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        line(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    line(buf);
  }

  private async exited(run: Run, code: number | null): Promise<void> {
    if (this.run !== run) return;
    this.run = null;
    rmSync(this.pidFile, { force: true });
    // Startup failures are launch()'s to report; stop() is intentional.
    if (this.stopping || !run.ready) return;
    await this.drain(run);
    const exit = librespotExit(run.lines, code);
    this.opts.log.warn("librespot exited", { code, error: exit.message });
    this.emit({ type: "lost", error: exit.message });
    if (exit.reason !== "unavailable") return;
    this.quickFailures = this.now() - run.startedAt < HEALTHY_AFTER_MS ? this.quickFailures + 1 : 1;
    void this.restart(new SpotifyPlaybackError(exit.reason, exit.message));
  }

  private async restart(cause: Error): Promise<void> {
    if (this.restarting) return;
    this.restarting = true;
    const minMs = this.opts.backoff?.minMs ?? 1000;
    const maxMs = this.opts.backoff?.maxMs ?? 16_000;
    const max = this.opts.maxQuickFailures ?? 5;
    let delay = minMs;
    let last = cause;
    try {
      while (!this.stopping && !this.run) {
        if (this.quickFailures >= max) {
          this.gaveUp = true;
          this.opts.log.error(
            "librespot keeps failing; not restarting it until Spotify is used again",
            {
              failures: this.quickFailures,
              error: last.message,
            },
          );
          return;
        }
        await this.sleepBackoff(delay);
        delay = Math.min(delay * 2, maxMs);
        if (this.stopping || this.run || this.starting) return;
        try {
          this.starting = this.launch().finally(() => {
            this.starting = null;
          });
          await this.starting;
          this.opts.log.info("librespot restarted");
          return;
        } catch (e) {
          last = e as Error;
          this.quickFailures++;
          this.opts.log.warn("librespot restart failed", { error: last.message });
          if (e instanceof SpotifyPlaybackError && (e.reason === "auth" || e.reason === "premium"))
            return;
        }
      }
    } finally {
      this.restarting = false;
    }
  }

  private sleepBackoff(ms: number): Promise<void> {
    const t = timer(ms);
    this.wakeBackoff = t.cancel;
    return t.done.finally(() => {
      this.wakeBackoff = null;
    });
  }

  /**
   * librespot `--onevent` splits its argument on whitespace and runs the first word, so the hook command goes into a
   * wrapper script at a path without whitespace.
   */
  private writeHook(): string {
    let dir = this.opts.runtimeDir;
    if (/\s/.test(dir)) dir = this.hookDir ??= mkdtempSync(join(tmpdir(), "wv-librespot-"));
    if (/\s/.test(dir)) {
      throw new SpotifyPlaybackError(
        "unavailable",
        `no directory without spaces for librespot's event hook (${dir})`,
      );
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "librespot-event");
    const command = [...this.opts.hook, this.opts.socket].map(shQuote).join(" ");
    writeFileSync(file, `#!/bin/sh\nexec ${command}\n`, { mode: 0o700 });
    chmodSync(file, 0o700);
    return file;
  }

  /**
   * A daemon that died hard leaves its librespot running: same device, still holding the audio device. Kill it when
   * the pid file names a librespot using our credentials dir.
   */
  private async killOrphan(): Promise<void> {
    let pid: number;
    try {
      pid = Number.parseInt(readFileSync(this.pidFile, "utf8"), 10);
    } catch {
      return;
    }
    rmSync(this.pidFile, { force: true });
    if (!Number.isInteger(pid) || pid <= 0 || !this.isOurs(pid)) return;
    this.opts.log.warn("killing a librespot left over by a previous daemon", { pid });
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
    const deadline = performance.now() + ORPHAN_TIMEOUT_MS;
    while (this.isOurs(pid) && performance.now() < deadline) await Bun.sleep(20);
  }

  /** Whether `pid` is a live librespot with our `--system-cache` (a dead or reused pid isn't). */
  private isOurs(pid: number): boolean {
    let args: string[];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    } catch {
      return false;
    }
    const i = args.indexOf("--system-cache");
    return i >= 0 && args[i + 1] === this.opts.systemCacheDir;
  }
}

export interface LibrespotEngineOptions extends Omit<
  SpotifyConnectEngineOptions,
  "kind" | "deviceVolume"
> {
  process: LibrespotProcess;
}

/** The Connect engine on wv's own librespot: wv sets its volume, and its events replace most polling. */
class LibrespotEngine extends SpotifyConnectEngine {
  readonly #process: LibrespotProcess;

  constructor({ process, ...opts }: LibrespotEngineOptions) {
    super({ ...opts, kind: "librespot", deviceVolume: false });
    this.#process = process;
    process.on((e) => this.onDeviceEvent(e));
  }

  /** librespot stops with the engine; the next `ensure()` starts it again. */
  override async stop(): Promise<void> {
    try {
      await super.stop();
    } finally {
      await this.#process.stop();
    }
  }
}

export function createLibrespotEngine(opts: LibrespotEngineOptions): SpotifyEngine {
  return new LibrespotEngine(opts);
}
