import { defineCommand } from "citty";
import * as v from "valibot";
import type { Config } from "../../core/config/schema.ts";
import { ProtocolMismatchError, type RpcClient } from "../../ipc/client.ts";
import type { Notifications, PlayerSnapshot } from "../../ipc/protocol.ts";
import { type Topic, TopicSchema } from "../../ipc/schema.ts";
import type { CliContext } from "../context.ts";
import { connectIfRunning, openDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { formatTemplate, livePosition } from "../format.ts";

/**
 * `wv events` (PLAN §16, §20): a never-ending stream for status bars. NDJSON `{"v":1,"topic":…,"data":…}` by default,
 * or one `--format` text line (or `--waybar` JSON object) per visible change. Survives daemon restarts without ever
 * starting the daemon itself after the first attempt, so a bar doesn't bring back a daemon the user stopped.
 */

type Icons = Config["ui"]["icons"];

/** Short topic names; full names are accepted too. */
export const TOPIC_ALIASES: Readonly<Record<string, Topic>> = {
  player: "player.state",
  position: "player.position",
  track: "track.changed",
  queue: "queue.changed",
  library: "library.changed",
  toast: "toast",
  auth: "auth.changed",
  sync: "sync.progress",
  download: "download.progress",
  config: "config.changed",
  discord: "discord.changed",
};

export const DEFAULT_TOPICS: readonly Topic[] = ["player.state", "track.changed"];
const DEFAULT_FORMAT = "{artist} — {title}";
const DEFAULT_TOOLTIP = "{title}\n{artists}\n{album}";
/** How often to look for the daemon's socket while it's down. */
const RETRY_MS = 1000;
/** A state whose position is this close to the previous one's extrapolation is the same state (no seek happened). */
const SAME_POSITION_MS = 1500;

/** `--topics player,track,…` → daemon topics, in order, without repeats. */
export function parseTopics(spec: string | undefined): Topic[] {
  if (spec === undefined) return [...DEFAULT_TOPICS];
  const topics = new Set<Topic>();
  for (const raw of spec.split(",")) {
    const name = raw.trim();
    if (!name) continue;
    const topic = TOPIC_ALIASES[name] ?? (v.is(TopicSchema, name) ? name : undefined);
    if (!topic) {
      throw new CliError(
        `unknown topic ${JSON.stringify(name)}; topics: ${Object.keys(TOPIC_ALIASES).join(", ")}`,
        Exit.usage,
      );
    }
    topics.add(topic);
  }
  if (topics.size === 0) throw new CliError("--topics needs at least one topic", Exit.usage);
  return [...topics];
}

/** What a bar shows while the daemon isn't running: nothing playing. Settings keep their last known values. */
export function offlineSnapshot(last: PlayerSnapshot | null, now: number): PlayerSnapshot {
  return {
    volume: last?.volume ?? 100,
    muted: last?.muted ?? false,
    shuffle: last?.shuffle ?? false,
    repeat: last?.repeat ?? "off",
    engine: last?.engine ?? "mpv",
    status: "stopped",
    track: null,
    positionMs: 0,
    durationMs: null,
    index: -1,
    queueLength: 0,
    sampledAt: now,
    stream: null,
  };
}

/**
 * Whether `next` shows the same thing as `prev`: the daemon sends a burst of identical states while a track loads,
 * and a playing position that moved on by the elapsed time is not a change either.
 */
export function sameState(prev: PlayerSnapshot, next: PlayerSnapshot): boolean {
  const rest = (s: PlayerSnapshot) => JSON.stringify({ ...s, positionMs: 0, sampledAt: 0 });
  if (rest(prev) !== rest(next)) return false;
  return Math.abs(livePosition(prev, next.sampledAt) - next.positionMs) < SAME_POSITION_MS;
}

function escapeMarkup(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export interface TextMode {
  format: string;
  /** Waybar's JSON (`return-type: json`) instead of a bare line; text and tooltip are Pango-escaped. */
  waybar: { tooltip: string } | null;
}

/** One output line of text mode. Nothing playing (or no daemon) is an empty text, which hides a bar module. */
export function renderText(
  mode: TextMode,
  s: PlayerSnapshot,
  icons: Icons,
  online: boolean,
): string {
  const text = s.track ? formatTemplate(mode.format, s, icons) : "";
  if (!mode.waybar) return text;
  const tooltip = s.track ? formatTemplate(mode.waybar.tooltip, s, icons) : "";
  const cls = online ? s.status : "offline";
  return JSON.stringify({
    text: escapeMarkup(text),
    tooltip: escapeMarkup(tooltip),
    class: cls,
    alt: cls,
  });
}

export interface EventStreamOptions {
  topics: Topic[];
  /** null: NDJSON. */
  text: TextMode | null;
  icons: Icons;
  /** A connection, or null while the daemon is down. `first` is the stream's very first attempt. */
  open(first: boolean): Promise<RpcClient | null>;
  /** One line to stdout (without the newline); throws when the reader is gone. */
  write(line: string): void;
  /** Chatter for stderr (daemon down, back). */
  notice(text: string): void;
  signal: AbortSignal;
  retryMs?: number;
}

/**
 * Runs until `signal` aborts or a write fails; a write failure is rethrown (EPIPE included: the caller decides what's
 * quiet).
 */
export async function streamEvents(o: EventStreamOptions): Promise<void> {
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  o.signal.addEventListener("abort", onAbort, { once: true });
  if (o.signal.aborted) stop.abort();
  const { promise: stopped, resolve: resolveStopped } = Promise.withResolvers<void>();
  stop.signal.addEventListener("abort", () => resolveStopped(), { once: true });
  let writeError: unknown = null;
  let lastLine: string | null = null;
  const lastData = new Map<string, string>();
  let snap: PlayerSnapshot | null = null;
  let printed: PlayerSnapshot | null = null;
  let online = false;
  let tick: ReturnType<typeof setTimeout> | undefined;
  const wanted = new Set<string>(o.topics);
  const needsTick = o.text !== null && o.text.format.includes("{position}");

  const write = (line: string) => {
    if (stop.signal.aborted) return;
    try {
      o.write(line);
    } catch (e) {
      writeError = e;
      stop.abort();
    }
  };

  const renderNow = () => {
    clearTimeout(tick);
    if (!snap || !o.text) return;
    const line = renderText(o.text, snap, o.icons, online);
    if (line !== lastLine) {
      lastLine = line;
      write(line);
    }
    // `{position}` moves on by itself: redraw just after the next whole second.
    if (needsTick && snap.status === "playing" && !stop.signal.aborted) {
      const pos = livePosition(snap);
      tick = setTimeout(renderNow, 1000 - (pos % 1000) + 5);
    }
  };

  const state = (s: PlayerSnapshot) => {
    snap = s;
    if (o.text) return renderNow();
    if (printed && sameState(printed, s)) return;
    printed = s;
    write(JSON.stringify({ v: 1, topic: "player.state", data: s }));
  };

  const event = (topic: string, data: unknown) => {
    if (topic === "player.state") return state(data as PlayerSnapshot);
    if (o.text) {
      // Partial updates between full states keep the line current.
      if (!snap) return;
      if (topic === "track.changed") {
        const d = data as Notifications["track.changed"];
        snap = { ...snap, track: d.track, index: d.index };
      } else if (topic === "player.position") {
        const d = data as Notifications["player.position"];
        snap = { ...snap, ...d };
      } else if (topic === "queue.changed") {
        const d = data as Notifications["queue.changed"];
        snap = { ...snap, queueLength: d.length, index: d.index };
      } else return;
      return renderNow();
    }
    if (!wanted.has(topic)) return;
    const json = JSON.stringify(data);
    if (lastData.get(topic) === json) return;
    lastData.set(topic, json);
    write(`{"v":1,"topic":${JSON.stringify(topic)},"data":${json}}`);
  };

  let down = false;
  /** Once per outage: say so on stderr and show a stopped player. */
  const goDown = (why: string) => {
    if (down) return;
    down = true;
    online = false;
    o.notice(why);
    state(offlineSnapshot(snap, Date.now()));
  };

  const subscribed: Topic[] = o.text
    ? ["player.state", "track.changed", "queue.changed"]
    : o.topics;

  let first = true;
  try {
    while (!stop.signal.aborted) {
      const client = await o.open(first);
      first = false;
      if (stop.signal.aborted) {
        client?.close();
        break;
      }
      if (!client) {
        goDown("wv: the daemon isn't running; waiting for it");
        await pause(o.retryMs ?? RETRY_MS, stopped);
        continue;
      }
      if (down) o.notice("wv: connected to the daemon");
      down = false;
      try {
        // Until the current state is out, player events are older than it; anything else waits its turn.
        let ready = false;
        const held: [string, unknown][] = [];
        await client.subscribe(subscribed, (topic, params) => {
          if (ready) event(topic, params);
          else if (
            topic !== "player.state" &&
            topic !== "player.position" &&
            topic !== "track.changed"
          )
            held.push([topic, params]);
        });
        const s = await client.call("player.state", {});
        online = true;
        state(s);
        ready = true;
        for (const [topic, params] of held) event(topic, params);
        await Promise.race([client.closed, stopped]);
      } catch {
        // The daemon went away mid-handshake; treated like any other disconnect below.
      } finally {
        client.close();
      }
      if (stop.signal.aborted) break;
      goDown("wv: the daemon went away; waiting for it");
      // Also keeps a daemon that accepts and then drops every connection from turning this into a busy loop.
      await pause(o.retryMs ?? RETRY_MS, stopped);
    }
  } finally {
    clearTimeout(tick);
    o.signal.removeEventListener("abort", onAbort);
  }
  if (writeError !== null) throw writeError;
}

/** Waits `ms`, or less when `stopped` settles first; leaves no timer behind. */
async function pause(ms: number, stopped: Promise<void>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  await Promise.race([promise, stopped]);
  clearTimeout(timer);
}

/**
 * How the stream connects: an already running daemon, else (first attempt only, unless --no-daemon) a started one.
 * A daemon speaking a newer protocol ends the stream: this client is outdated and retrying can't fix that.
 */
export function eventConnector(
  ctx: CliContext,
  start: typeof openDaemon = openDaemon,
): (first: boolean) => Promise<RpcClient | null> {
  return async (first) => {
    try {
      const running = await connectIfRunning(ctx);
      if (running || !first || ctx.globals.noDaemon) return running;
    } catch (e) {
      if (e instanceof ProtocolMismatchError) throw new CliError(e.message, Exit.daemonUnavailable);
      // Restarting for a newer client (DaemonRestartingError), or a handshake cut short: try again shortly.
      return null;
    }
    try {
      return await start(ctx, "cli");
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      ctx.out.info(`wv: ${e.message}`);
      return null;
    }
  };
}

function isEpipe(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && e.code === "EPIPE";
}

/**
 * Runs a never-ending stdout stream: `fn` gets a signal that aborts on SIGINT/SIGTERM or when stdout's reader goes
 * away (EPIPE), and a line writer. Those endings are quiet (exit 0); other failures propagate.
 */
export async function streamStdout(
  fn: (signal: AbortSignal, write: (line: string) => void) => Promise<void>,
): Promise<void> {
  const ac = new AbortController();
  const quit = () => ac.abort();
  let streamError: unknown = null;
  // A closed pipe usually surfaces as an error event rather than a throw from write().
  const onStdoutError = (e: unknown) => {
    if (!isEpipe(e)) streamError = e;
    ac.abort();
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  process.stdout.on("error", onStdoutError);
  try {
    await fn(ac.signal, (line) => void process.stdout.write(`${line}\n`));
  } catch (e) {
    if (!isEpipe(e)) throw e;
  } finally {
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
    // The stdout listener stays: an EPIPE for a write still in flight would otherwise crash the exit as unhandled.
  }
  if (streamError !== null) throw streamError;
}

export const events = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "events",
      description: "Stream player events for status bars: NDJSON, or a text line per change",
    },
    args: {
      topics: {
        type: "string",
        description: `NDJSON topics, comma-separated: ${Object.keys(TOPIC_ALIASES).join(",")} (default player,track)`,
      },
      format: {
        type: "string",
        description:
          "print a text line per change instead, e.g. '{artist} — {title}' (as wv status --format)",
      },
      waybar: {
        type: "boolean",
        description: `print Waybar JSON lines {text, tooltip, class, alt} (default --format '${DEFAULT_FORMAT}')`,
      },
      tooltip: { type: "string", description: "--waybar tooltip template; \\n starts a new line" },
    },
    async run({ args }) {
      const topics = parseTopics(args.topics);
      const textWanted = !ctx.out.json && (args.format !== undefined || !!args.waybar);
      if (textWanted && args.topics !== undefined)
        throw new CliError(
          "--topics is for NDJSON; --format and --waybar follow the player",
          Exit.usage,
        );
      if (args.tooltip !== undefined && !args.waybar)
        throw new CliError("--tooltip needs --waybar", Exit.usage);
      const text: TextMode | null = textWanted
        ? {
            format: args.format ?? DEFAULT_FORMAT,
            // A literal `\n` (what a shell or a bar's config passes) is the only way to ask for a line break.
            waybar: args.waybar
              ? { tooltip: args.tooltip?.replaceAll("\\n", "\n") ?? DEFAULT_TOOLTIP }
              : null,
          }
        : null;
      const icons = (await ctx.config()).ui.icons;
      await streamStdout((signal, write) =>
        streamEvents({
          topics,
          text,
          icons,
          open: eventConnector(ctx),
          write,
          notice: (msg) => ctx.out.info(msg),
          signal,
        }),
      );
    },
  });
