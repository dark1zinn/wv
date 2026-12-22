import type { Config } from "../../core/config/schema.ts";
import type { Logger } from "../../core/log.ts";
import type { Notifications, PlayerSnapshot, TrackInfo } from "../../ipc/protocol.ts";
import type { PlaybackHub } from "./hub.ts";

/**
 * Desktop notifications (PLAN §20): `notify-send` on Linux, `osascript` on macOS. One wv notification at a time
 * (replaced, not stacked), shown when another track starts playing and for error toasts.
 */

export interface SpawnResult {
  code: number;
  stdout: string;
}

/** Runs argv to completion; rejects when the binary can't be started at all. */
export type NotifySpawn = (argv: string[]) => Promise<SpawnResult>;

export interface NotifyOptions {
  hub: PlaybackHub;
  /** The live `integrations` table (config.set assigns into it in place). */
  config: Config["integrations"];
  log: Logger;
  /** Cover file for a track, null without one. */
  art: (trackId: number) => Promise<string | null>;
  platform?: NodeJS.Platform;
  spawn?: NotifySpawn;
}

interface Shown {
  summary: string;
  body: string;
  icon: string | null;
  urgency: "low" | "normal";
}

/** Rapid skips: only the track still current this long after the last skip is announced. */
const COALESCE_MS = 1000;
/** The notification doesn't wait longer for a cover than this. */
const ART_WAIT_MS = 300;
/** The same error text within this window is one notification. */
const SAME_ERROR_MS = 10_000;
const SPAWN_TIMEOUT_MS = 5000;
const CLOSE_WAIT_MS = 1000;
/** `--print-id` / `--replace-id` arrived in libnotify 0.7.9. */
const REPLACE_ID_SINCE = [0, 7, 9];

async function spawnProcess(argv: string[]): Promise<SpawnResult> {
  const proc = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: SPAWN_TIMEOUT_MS,
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

/** notify-send bodies are Pango markup on most notification servers. */
export function escapeMarkup(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** An AppleScript string literal. */
export function appleScriptString(s: string): string {
  return `"${s.replace(/[\\"]/g, "\\$&").replace(/[\r\n]+/g, " ")}"`;
}

function supportsReplaceId(version: string): boolean {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  for (let i = 0; i < 3; i++) if (v[i] !== REPLACE_ID_SINCE[i]) return v[i]! > REPLACE_ID_SINCE[i]!;
  return true;
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms).unref();
  return promise;
}

export class NotifyService {
  readonly #o: NotifyOptions;
  readonly #platform: NodeJS.Platform;
  readonly #spawn: NotifySpawn;
  #off: (() => void)[] = [];
  #closed = false;
  /** The current track as last seen, and whether it still waits to be announced once it plays. */
  #trackId: number | null = null;
  #armed = false;
  #timer: Timer | undefined;
  /** Notifications go out one at a time, so each knows the id of the one it replaces. */
  #chain: Promise<void> = Promise.resolve();
  /** How notify-send replaces the previous notification; null until probed. */
  #replace: "id" | "hint" | null = null;
  #replaceId: string | null = null;
  #missing = false;
  #failing = false;
  #lastError: { text: string; at: number } | null = null;

  constructor(opts: NotifyOptions) {
    this.#o = opts;
    this.#platform = opts.platform ?? process.platform;
    this.#spawn = opts.spawn ?? spawnProcess;
  }

  start(): void {
    if (this.#off.length > 0 || this.#closed) return;
    // Whatever is current now (a restored, paused session) is not news.
    this.#trackId = this.#o.hub.snapshot().track?.id ?? null;
    this.#off = [
      this.#o.hub.onPlayback((s) => this.#onPlayback(s)),
      this.#o.hub.onToast((t) => this.#onToast(t)),
    ];
  }

  configChanged(key: string): void {
    if (key !== "integrations.notifications") return;
    if (this.#o.config.notifications !== "track-change") this.#cancel();
    // Re-enabling looks for the binary again (it may have been installed since).
    if (this.#o.config.notifications !== "off") this.#missing = false;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const off of this.#off) off();
    this.#off = [];
    this.#cancel();
    await Promise.race([this.#chain, sleep(CLOSE_WAIT_MS)]);
  }

  #cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #onPlayback(s: PlayerSnapshot): void {
    const id = s.track?.id ?? null;
    if (id !== this.#trackId) {
      this.#trackId = id;
      this.#armed = id !== null;
    }
    // It is news once it plays: until then (loading, or skipped to while paused) the player reports it as paused.
    if (!this.#armed || s.status !== "playing") return;
    this.#armed = false;
    if (this.#o.config.notifications !== "track-change") return;
    this.#cancel();
    this.#timer = setTimeout(() => this.#fire(), COALESCE_MS);
    this.#timer.unref();
  }

  #fire(): void {
    this.#timer = undefined;
    const track = this.#o.hub.snapshot().track;
    if (this.#closed || this.#o.config.notifications !== "track-change") return;
    if (!track || track.id !== this.#trackId) return;
    this.#enqueue(async () => this.#show(await this.#trackNotification(track)));
  }

  async #trackNotification(t: TrackInfo): Promise<Shown> {
    const late = Promise.withResolvers<null>();
    const timer = setTimeout(() => late.resolve(null), ART_WAIT_MS);
    const icon = await Promise.race([this.#o.art(t.id).catch(() => null), late.promise]);
    clearTimeout(timer);
    const body = [t.artists.join(", "), t.album].filter((p) => p).join(" · ");
    return { summary: t.title, body, icon, urgency: "low" };
  }

  #onToast(t: Notifications["toast"]): void {
    if (t.level !== "error" || this.#o.config.notifications === "off") return;
    const now = Date.now();
    const last = this.#lastError;
    if (last && last.text === t.text && now - last.at < SAME_ERROR_MS) return;
    this.#lastError = { text: t.text, at: now };
    this.#enqueue(() => this.#show({ summary: "wv", body: t.text, icon: null, urgency: "normal" }));
  }

  #enqueue(job: () => Promise<void>): void {
    this.#chain = this.#chain.then(job).catch((e: unknown) => {
      this.#o.log.error("notification failed", { error: e });
    });
  }

  async #show(n: Shown): Promise<void> {
    if (this.#closed || this.#missing) return;
    if (this.#platform === "linux") await this.#notifySend(n);
    else if (this.#platform === "darwin") await this.#osascript(n);
  }

  async #notifySend(n: Shown): Promise<void> {
    const mode = await this.#probe();
    if (!mode || this.#closed) return;
    const argv = ["notify-send", "--app-name=wv", `--urgency=${n.urgency}`];
    if (n.icon) argv.push(`--icon=${n.icon}`);
    if (mode === "id") {
      argv.push("--print-id");
      if (this.#replaceId) argv.push(`--replace-id=${this.#replaceId}`);
    } else {
      argv.push("--hint=string:x-canonical-private-synchronous:wv");
    }
    // `--`: a title may begin with "-".
    argv.push("--", n.summary, escapeMarkup(n.body));
    const r = await this.#run(argv);
    if (r && mode === "id") {
      const id = r.stdout.trim();
      if (/^\d+$/.test(id)) this.#replaceId = id;
    }
  }

  async #osascript(n: Shown): Promise<void> {
    const script = `display notification ${appleScriptString(n.body)} with title ${appleScriptString(n.summary)}`;
    await this.#run(["osascript", "-e", script]);
  }

  /** Which way notify-send can replace a notification; null when it isn't installed. */
  async #probe(): Promise<"id" | "hint" | null> {
    if (this.#replace) return this.#replace;
    const r = await this.#run(["notify-send", "--version"]);
    if (!r) return null;
    this.#replace = r.code === 0 && supportsReplaceId(r.stdout) ? "id" : "hint";
    return this.#replace;
  }

  /** Null when the binary is missing or the command failed; logs only when that state changes. */
  async #run(argv: string[]): Promise<SpawnResult | null> {
    let r: SpawnResult;
    try {
      r = await this.#spawn(argv);
    } catch (e) {
      this.#missing = true;
      this.#replace = null;
      this.#o.log.info(`${argv[0]} not available: no desktop notifications`, { error: e });
      return null;
    }
    if (r.code !== 0) {
      if (!this.#failing) this.#o.log.warn(`${argv[0]} failed`, { exitCode: r.code });
      this.#failing = true;
      return null;
    }
    if (this.#failing) this.#o.log.info(`${argv[0]} works again`);
    this.#failing = false;
    return r;
  }
}
