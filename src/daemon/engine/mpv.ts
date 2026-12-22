import { rmSync } from "node:fs";
import * as v from "valibot";
import type { Logger } from "../../core/log.ts";
import type { Playable } from "../../providers/types.ts";
import { MpvIpcClient, type MpvEventMessage } from "./mpv-ipc.ts";
import type { EngineEvent, EngineState, LoadOptions, PlaybackEngine } from "./types.ts";

/** mpv playback engine over JSON IPC (PLAN §8.1). */

export type EqPreset = "flat" | "bass" | "vocal" | "treble" | "custom";

export interface MpvProcess {
  exited: Promise<number>;
  kill(signal?: number): void;
  pid?: number;
}

export interface MpvEngineOptions {
  mpvPath: string;
  socketPath: string;
  log: Logger;
  normalize: "off" | "replaygain" | "loudnorm";
  gapless: boolean;
  /** `custom`: 10 bands in dB at 31, 62, 125, 250, 500, 1k, 2k, 4k, 8k, 16k Hz. */
  eq: { preset: EqPreset; custom: number[] };
  /** Extra mpv arguments appended last (tests use `--ao=null`). */
  extraArgs?: string[];
  /** Test seam: how mpv gets started. Default spawns the real binary with Bun.spawn. */
  spawn?: (argv: string[]) => MpvProcess;
  /** Respawn backoff bounds, default 500 → 8000 ms (doubling). */
  backoff?: { minMs: number; maxMs: number };
}

const EQ_BANDS_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
const EQ_PRESETS: Record<Exclude<EqPreset, "custom">, readonly number[]> = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  vocal: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
  treble: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
};

/** Audio settings `config.set` can change while mpv runs. */
export type MpvAudioSettings = Pick<MpvEngineOptions, "normalize" | "gapless" | "eq">;

/** The `--af` filter chain (loudnorm, then the EQ bands that aren't 0 dB). Pure. */
function audioFilters(opts: Pick<MpvEngineOptions, "normalize" | "eq">): string {
  const filters: string[] = [];
  if (opts.normalize === "loudnorm") filters.push("loudnorm=I=-14");
  const gains = opts.eq.preset === "custom" ? opts.eq.custom : EQ_PRESETS[opts.eq.preset];
  EQ_BANDS_HZ.forEach((hz, i) => {
    const g = gains[i] ?? 0;
    if (g !== 0 && Number.isFinite(g)) filters.push(`equalizer=f=${hz}:t=o:w=1:g=${g}`);
  });
  return filters.join(",");
}

/** The mpv command line (without the binary) for the given settings. Pure. */
export function buildMpvArgs(
  opts: Pick<MpvEngineOptions, "socketPath" | "normalize" | "gapless" | "eq">,
): string[] {
  const args = [
    "--idle=yes",
    "--no-video",
    "--no-terminal",
    `--input-ipc-server=${opts.socketPath}`,
    `--gapless-audio=${opts.gapless ? "yes" : "no"}`,
    "--prefetch-playlist=yes",
    "--cache=yes",
    "--demuxer-max-bytes=32MiB",
    "--volume-max=100",
    "--audio-client-name=wv",
    "--ytdl=no",
    "--no-config",
  ];
  if (opts.normalize === "replaygain") args.push("--replaygain=track");
  const af = audioFilters(opts);
  if (af) args.push(`--af=${af}`);
  return args;
}

const OBSERVED = ["time-pos", "pause", "idle-active", "duration", "volume", "mute"] as const;

const PropertyChange = v.object({
  event: v.literal("property-change"),
  name: v.string(),
  data: v.optional(v.unknown()),
});
const StartFile = v.object({ event: v.literal("start-file"), playlist_entry_id: v.number() });
const EndFile = v.object({
  event: v.literal("end-file"),
  reason: v.string(),
  playlist_entry_id: v.number(),
  file_error: v.optional(v.string()),
});
const FileLoaded = v.object({ event: v.literal("file-loaded") });
const MpvEvent = v.variant("event", [PropertyChange, StartFile, EndFile, FileLoaded]);
const LoadfileReply = v.object({ playlist_entry_id: v.number() });
const PlaylistReply = v.array(v.object({ id: v.number(), current: v.optional(v.boolean()) }));

const POSITION_INTERVAL_MS = 250;
const SOCKET_TIMEOUT_MS = 3000;
const SOCKET_POLL_MS = 20;
const QUIT_TIMEOUT_MS = 1000;
/** Bound for each step of asking a leftover mpv to quit. */
const ORPHAN_TIMEOUT_MS = 1000;
const HEALTHY_AFTER_MS = 60_000;
const SIGKILL = 9;

interface Entry {
  id: number;
  item: Playable;
  /** Became current because mpv moved on from the previous item by itself. */
  gapless: boolean;
}

function defaultSpawn(argv: string[]): MpvProcess {
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return { exited: proc.exited, kill: (s) => proc.kill(s), pid: proc.pid };
}

/** Escape one item of an mpv string-list option (`,` separates items). */
function escapeListItem(s: string): string {
  return s.replace(/[\\,]/g, (m) => `\\${m}`);
}

/**
 * A daemon that died hard leaves its mpv running on our socket path. Ask it to quit before spawning a new one,
 * otherwise it keeps holding the audio device (and possibly playing) forever.
 */
async function quitOrphan(socketPath: string): Promise<void> {
  const handlers = { onEvent: () => {}, onClose: () => {} };
  const within = <T>(p: Promise<T>, ms: number) =>
    Promise.race([p, Bun.sleep(ms).then(() => undefined)]).catch(() => undefined);
  let orphan: MpvIpcClient;
  try {
    orphan = await MpvIpcClient.connect(socketPath, handlers);
  } catch {
    return; // No socket, or nothing listening: nothing to clean up.
  }
  // A wedged mpv may never answer; every step is bounded.
  const pid = await within(orphan.command(["get_property", "pid"]), ORPHAN_TIMEOUT_MS);
  await within(orphan.command(["quit"]), ORPHAN_TIMEOUT_MS);
  orphan.close();
  // It keeps accepting connections until it has really exited; launch() must not connect to it.
  const deadline = performance.now() + ORPHAN_TIMEOUT_MS;
  while (performance.now() < deadline) {
    try {
      (await MpvIpcClient.connect(socketPath, handlers)).close();
    } catch {
      return;
    }
    await Bun.sleep(SOCKET_POLL_MS);
  }
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

export class MpvEngine implements PlaybackEngine {
  readonly kind = "mpv" as const;

  private readonly opts: MpvEngineOptions;
  private readonly log: Logger;
  private readonly spawnFn: (argv: string[]) => MpvProcess;
  private readonly listeners = new Set<(e: EngineEvent) => void>();
  private readonly st: EngineState = {
    idle: true,
    paused: false,
    positionMs: 0,
    durationMs: null,
    volume: 100,
    muted: false,
  };

  private proc: MpvProcess | null = null;
  private client: MpvIpcClient | null = null;
  private running = false;
  private stopping = false;

  private current: Entry | null = null;
  private preloaded: Entry | null = null;
  /**
   * Latest `start-file` (+ `file-loaded`) seen. mpv may send these before the `loadfile` reply that
   * tells us the entry id, so `started` is emitted once both sides are known.
   */
  private loading: { id: number; loaded: boolean } | null = null;
  /** A `load` is on its way: until its `start-file`, position reports are about the file it replaces. */
  private replacing = false;
  /** An `end-file` error for an entry we don't know yet (its `loadfile` reply is still in flight). */
  private earlyFailure: { id: number; error: string } | null = null;
  /** Entry reloaded by crash recovery: its start is not announced as `started`. */
  private silentEntryId = -1;
  /** The current item hit EOF with nothing queued: emit `ended` once mpv is idle. */
  private endedPending = false;

  private lastPositionAt = Number.NEGATIVE_INFINITY;
  private positionTimer: Timer | null = null;

  /** Pending while recovering from a crash; public commands wait on it. */
  private recovery: Promise<void> | null = null;
  private nextBackoffMs: number;
  private launchedAt = 0;
  private wakeBackoff: (() => void) | null = null;

  constructor(opts: MpvEngineOptions) {
    this.opts = opts;
    this.log = opts.log.child({ engine: "mpv" });
    this.spawnFn = opts.spawn ?? defaultSpawn;
    this.nextBackoffMs = opts.backoff?.minMs ?? 500;
  }

  /** PID of the running mpv process, if any. */
  get pid(): number | undefined {
    return this.proc?.pid;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.stopping = false;
    await quitOrphan(this.opts.socketPath);
    await this.launch();
    this.running = true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    this.wakeBackoff?.();
    this.clearPositionTimer();
    const proc = this.proc;
    const client = this.client;
    if (proc) {
      client?.command(["quit"]).catch(() => {});
      const exited = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(QUIT_TIMEOUT_MS).then(() => false),
      ]);
      if (!exited) proc.kill(SIGKILL);
    }
    client?.close();
    this.client = null;
    this.proc = null;
    rmSync(this.opts.socketPath, { force: true });
  }

  async load(item: Playable, opts: LoadOptions = {}): Promise<void> {
    const c = await this.connection();
    // From here on the state is the new item's; the previous file plays on for a moment and still reports its position.
    this.st.positionMs = opts.startMs ?? 0;
    this.replacing = true;
    let id: number;
    try {
      if (opts.paused) await this.setPaused(c, true);
      id = await this.loadfile(c, item, "replace", opts.startMs);
    } catch (err) {
      this.replacing = false;
      throw err;
    }
    this.preloaded = null;
    this.endedPending = false;
    this.becameCurrent({ id, item, gapless: false });
    if (!opts.paused) await this.setPaused(c, false);
  }

  async preload(item: Playable): Promise<void> {
    const c = await this.connection();
    await this.dropPreload(c);
    const id = await this.loadfile(c, item, "append");
    this.preloaded = { id, item, gapless: false };
  }

  async clearPreload(): Promise<void> {
    await this.dropPreload(await this.connection());
  }

  async unload(): Promise<void> {
    const c = await this.connection();
    this.current = null;
    this.preloaded = null;
    this.loading = null;
    this.endedPending = false;
    await c.command(["stop"]);
  }

  async play(): Promise<void> {
    await this.setPaused(await this.connection(), false);
  }

  async pause(): Promise<void> {
    await this.setPaused(await this.connection(), true);
  }

  async seek(ms: number): Promise<void> {
    const target = Math.max(0, ms);
    await (await this.connection()).command(["seek", target / 1000, "absolute"]);
    this.st.positionMs = target;
    this.emitPosition();
  }

  async setVolume(volume: number): Promise<void> {
    const vol = Math.min(100, Math.max(0, volume));
    await (await this.connection()).command(["set_property", "volume", vol]);
  }

  async setMuted(muted: boolean): Promise<void> {
    await (await this.connection()).command(["set_property", "mute", muted]);
  }

  /**
   * Apply changed audio settings (`config.set`): a running mpv gets them as properties right away (the filter
   * chain takes effect immediately), and a respawned one starts with them.
   */
  async configure(settings: MpvAudioSettings): Promise<void> {
    this.opts.normalize = settings.normalize;
    this.opts.gapless = settings.gapless;
    this.opts.eq = settings.eq;
    if (!this.running || !this.client) return;
    const c = await this.connection();
    await c.command(["set_property", "gapless-audio", settings.gapless ? "yes" : "no"]);
    await c.command([
      "set_property",
      "replaygain",
      settings.normalize === "replaygain" ? "track" : "no",
    ]);
    await c.command(["set_property", "af", audioFilters(settings)]);
  }

  state(): EngineState {
    return { ...this.st };
  }

  on(listener: (e: EngineEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ── process lifecycle ─────────────────────────────────────────────────────

  private async launch(): Promise<void> {
    rmSync(this.opts.socketPath, { force: true });
    const argv = [
      this.opts.mpvPath,
      ...buildMpvArgs(this.opts),
      // Carried across respawns so a recovered mpv never blares at the default volume.
      `--volume=${this.st.volume}`,
      `--mute=${this.st.muted ? "yes" : "no"}`,
      `--pause=${this.st.paused ? "yes" : "no"}`,
      ...(this.opts.extraArgs ?? []),
    ];
    const proc = this.spawnFn(argv);
    this.proc = proc;
    let exited = false;
    void proc.exited.then((code) => {
      exited = true;
      this.onExit(proc, code);
    });
    try {
      const client = await MpvIpcClient.connectWithRetry(
        this.opts.socketPath,
        {
          onEvent: (msg) => {
            if (this.client === client) this.onEvent(msg);
          },
          onClose: () => {},
        },
        { timeoutMs: SOCKET_TIMEOUT_MS, stepMs: SOCKET_POLL_MS, abort: () => exited },
      );
      this.client = client;
      await Promise.all(
        OBSERVED.map((name, i) => client.command(["observe_property", i + 1, name])),
      );
    } catch (err) {
      this.client?.close();
      this.client = null;
      if (!exited) proc.kill(SIGKILL);
      throw err;
    }
    this.launchedAt = performance.now();
    this.log.info("mpv started", { pid: proc.pid });
  }

  private onExit(proc: MpvProcess, code: number): void {
    if (proc !== this.proc) return;
    this.proc = null;
    this.client?.close();
    this.client = null;
    if (!this.running || this.stopping || this.recovery) return;
    const error = `mpv exited unexpectedly (code ${code})`;
    this.log.warn("mpv crashed", { code });
    this.recovery = this.recover(error).finally(() => {
      this.recovery = null;
    });
  }

  private async recover(error: string): Promise<void> {
    this.clearPositionTimer();
    this.emit({ type: "crashed", error });
    const resume = this.current;
    const preload = this.preloaded;
    const atMs = this.st.positionMs;
    this.loading = null;
    this.endedPending = false;
    const minMs = this.opts.backoff?.minMs ?? 500;
    const maxMs = this.opts.backoff?.maxMs ?? 8000;
    if (performance.now() - this.launchedAt >= HEALTHY_AFTER_MS) this.nextBackoffMs = minMs;
    while (!this.stopping) {
      const delay = this.nextBackoffMs;
      this.nextBackoffMs = Math.min(delay * 2, maxMs);
      await this.sleepBackoff(delay);
      if (this.stopping) return;
      try {
        await this.launch();
        if (this.stopping) {
          this.proc?.kill(SIGKILL);
          return;
        }
        const c = this.client;
        if (!c) throw new Error("mpv IPC disconnected");
        this.current = null;
        this.preloaded = null;
        if (resume) {
          const id = await this.loadfile(c, resume.item, "replace", atMs > 0 ? atMs : undefined);
          this.silentEntryId = id;
          this.st.positionMs = atMs;
          this.becameCurrent({ id, item: resume.item, gapless: false });
        }
        if (preload) {
          const id = await this.loadfile(c, preload.item, "append");
          this.preloaded = { id, item: preload.item, gapless: false };
        }
        this.log.info("mpv recovered", { resumedAtMs: resume ? atMs : null });
        this.emit({ type: "state", state: this.state() });
        this.emit({ type: "recovered" });
        return;
      } catch (err) {
        this.log.warn("mpv respawn failed", { err, nextDelayMs: this.nextBackoffMs });
        this.client?.close();
        this.client = null;
        this.proc?.kill(SIGKILL);
        this.proc = null;
      }
    }
  }

  private sleepBackoff(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    this.wakeBackoff = () => {
      clearTimeout(timer);
      resolve();
    };
    return promise.finally(() => {
      this.wakeBackoff = null;
    });
  }

  /** The live IPC connection, waiting out a crash recovery first. */
  private async connection(): Promise<MpvIpcClient> {
    if (this.recovery) await this.recovery;
    if (!this.running || !this.client) throw new Error("mpv engine is not running");
    return this.client;
  }

  // ── commands ──────────────────────────────────────────────────────────────

  private async loadfile(
    c: MpvIpcClient,
    item: Playable,
    flags: "replace" | "append",
    startMs?: number,
  ): Promise<number> {
    if (item.kind === "connect") throw new Error("mpv cannot play Spotify Connect items");
    const options: Record<string, string> = {};
    if (startMs !== undefined && startMs > 0) options.start = (startMs / 1000).toFixed(3);
    if (item.kind === "url" && item.headers) {
      const fields: string[] = [];
      for (const [k, val] of Object.entries(item.headers)) {
        // mpv always sends its own User-Agent; a second one in the header fields would make two.
        if (k.toLowerCase() === "user-agent") options["user-agent"] = val;
        else fields.push(escapeListItem(`${k}: ${val}`));
      }
      if (fields.length > 0) options["http-header-fields"] = fields.join(",");
    }
    const url = item.kind === "file" ? item.path : item.url;
    const data = await c.command(
      Object.keys(options).length > 0
        ? { name: "loadfile", url, flags, options }
        : { name: "loadfile", url, flags },
    );
    return v.parse(LoadfileReply, data).playlist_entry_id;
  }

  private async dropPreload(c: MpvIpcClient): Promise<void> {
    const pre = this.preloaded;
    if (!pre) return;
    this.preloaded = null;
    const playlist = v.parse(PlaylistReply, await c.command(["get_property", "playlist"]));
    const index = playlist.findIndex((e) => e.id === pre.id && !e.current);
    if (index >= 0) await c.command(["playlist-remove", index]);
  }

  // ── events ────────────────────────────────────────────────────────────────

  private onEvent(msg: MpvEventMessage): void {
    const parsed = v.safeParse(MpvEvent, msg);
    if (!parsed.success) return;
    const ev = parsed.output;
    switch (ev.event) {
      case "property-change":
        this.onProperty(ev.name, ev.data);
        return;
      case "start-file":
        this.onStartFile(ev.playlist_entry_id);
        return;
      case "file-loaded":
        this.onFileLoaded();
        return;
      case "end-file":
        this.onEndFile(ev.reason, ev.playlist_entry_id, ev.file_error);
        return;
    }
  }

  /** `entry` (from a `loadfile replace` reply) is now the current item. */
  private becameCurrent(entry: Entry): void {
    this.current = entry;
    if (this.earlyFailure?.id === entry.id) {
      const { error } = this.earlyFailure;
      this.earlyFailure = null;
      this.fail(entry, error);
      return;
    }
    this.announceStart();
  }

  private onStartFile(id: number): void {
    this.loading = { id, loaded: false };
    this.replacing = false;
    if (this.preloaded?.id === id) {
      this.st.positionMs = 0;
      // mpv moved on to the preload by itself (EOF or a failed current item).
      this.current = { ...this.preloaded, gapless: true };
      this.preloaded = null;
      // Drop finished entries so the playlist stays [current] (+ the next preload).
      this.client?.command(["playlist-clear"]).catch(() => {});
    }
  }

  private onFileLoaded(): void {
    if (!this.loading) return;
    this.loading.loaded = true;
    this.announceStart();
  }

  private announceStart(): void {
    const cur = this.current;
    if (!cur || !this.loading?.loaded || this.loading.id !== cur.id) return;
    this.loading = null;
    if (cur.id === this.silentEntryId) {
      this.silentEntryId = -1;
      return;
    }
    this.emit({ type: "started", item: cur.item, gapless: cur.gapless });
  }

  private onEndFile(reason: string, id: number, fileError: string | undefined): void {
    const error = fileError ?? "playback failed";
    if (this.current?.id !== id) {
      if (reason === "error" && this.preloaded?.id !== id) this.earlyFailure = { id, error };
      return;
    }
    if (reason === "error") this.fail(this.current, error);
    else if (reason === "eof" && !this.preloaded) this.endedPending = true;
    // stop / redirect / quit come from our own load/unload/stop: nothing to report.
  }

  private fail(entry: Entry, error: string): void {
    if (this.current === entry) this.current = null;
    if (this.loading?.id === entry.id) this.loading = null;
    this.emit({ type: "failed", item: entry.item, error });
  }

  private onProperty(name: string, data: unknown): void {
    let changed = false;
    switch (name) {
      case "time-pos":
        if (typeof data === "number") this.onTimePos(Math.round(data * 1000));
        return;
      case "pause":
        if (typeof data === "boolean" && data !== this.st.paused) {
          this.st.paused = data;
          changed = true;
        }
        break;
      case "idle-active":
        if (typeof data === "boolean" && data !== this.st.idle) {
          this.st.idle = data;
          if (data) {
            this.st.positionMs = 0;
            this.st.durationMs = null;
          }
          changed = true;
        }
        break;
      case "duration": {
        const ms = typeof data === "number" ? Math.round(data * 1000) : null;
        if (ms !== this.st.durationMs) {
          this.st.durationMs = ms;
          changed = true;
        }
        break;
      }
      case "volume":
        if (typeof data === "number" && data !== this.st.volume) {
          this.st.volume = data;
          changed = true;
        }
        break;
      case "mute":
        if (typeof data === "boolean" && data !== this.st.muted) {
          this.st.muted = data;
          changed = true;
        }
        break;
      default:
        return;
    }
    if (!changed || this.recovery) return;
    this.emit({ type: "state", state: this.state() });
    if (name === "idle-active" && this.st.idle && this.endedPending) {
      this.endedPending = false;
      this.current = null;
      this.emit({ type: "ended" });
    }
  }

  /**
   * mpv acknowledges the command before it reports the property change. The state follows the acknowledgement, so
   * whoever awaits play/pause/load reads the new state, not the one before; the late report then changes nothing.
   */
  private async setPaused(c: MpvIpcClient, paused: boolean): Promise<void> {
    await c.command(["set_property", "pause", paused]);
    this.onProperty("pause", paused);
  }

  private onTimePos(ms: number): void {
    if (this.recovery || this.replacing) return;
    this.st.positionMs = ms;
    const since = performance.now() - this.lastPositionAt;
    if (since >= POSITION_INTERVAL_MS) {
      this.emitPosition();
    } else if (!this.positionTimer) {
      this.positionTimer = setTimeout(() => {
        this.positionTimer = null;
        this.emitPosition();
      }, POSITION_INTERVAL_MS - since);
    }
  }

  private emitPosition(): void {
    this.clearPositionTimer();
    this.lastPositionAt = performance.now();
    this.emit({ type: "position", positionMs: this.st.positionMs });
  }

  private clearPositionTimer(): void {
    if (!this.positionTimer) return;
    clearTimeout(this.positionTimer);
    this.positionTimer = null;
  }

  private emit(e: EngineEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(e);
      } catch (err) {
        this.log.error("engine listener threw", { err, event: e.type });
      }
    }
  }
}
