import { defineCommand } from "citty";
import type { LyricsView, Notifications, PlayerSnapshot, TrackInfo } from "../../ipc/protocol.ts";
import type { CliContext } from "../context.ts";
import { withDaemon } from "../daemon-client.ts";
import { CliError, Exit } from "../exit.ts";
import { livePosition, trackLine } from "../format.ts";
import { streamStdout } from "./events.ts";

/** `wv lyrics [--follow]` (PLAN §16, §21): the current track's lyrics, or its synced lines as they become current. */

export interface FollowClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: FollowClock = {
  now: Date.now,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface FollowOptions {
  print(line: string): void;
  /** Header line for a new track. */
  header(track: TrackInfo): string;
  lyrics(trackId: number): Promise<LyricsView>;
  clock?: FollowClock;
}

/** Index of the line current at `ms` (the last one starting at or before it), -1 before the first. */
export function currentLine(lines: readonly { atMs: number }[], ms: number): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.atMs <= ms) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Prints each synced line when it becomes current, from player states and position updates: the position is
 * extrapolated between them, and one timer waits for the next line while playing.
 */
export class LyricsFollower {
  readonly #o: FollowOptions;
  readonly #clock: FollowClock;
  #snap: PlayerSnapshot | null = null;
  #trackId: number | null = null;
  #lyrics: LyricsView | null = null;
  /** Line last printed for the current track (-1: none yet, or the position is before the first line). */
  #printed = -1;
  #timer: unknown = null;
  #closed = false;

  constructor(o: FollowOptions) {
    this.#o = o;
    this.#clock = o.clock ?? realClock;
  }

  state(s: PlayerSnapshot): void {
    if (this.#closed) return;
    this.#snap = s;
    const id = s.track?.id ?? null;
    if (id !== this.#trackId) {
      this.#trackId = id;
      this.#lyrics = null;
      this.#printed = -1;
      if (s.track) this.#load(s.track);
    }
    this.#sync();
  }

  position(p: Notifications["player.position"]): void {
    if (this.#closed || !this.#snap) return;
    this.#snap = { ...this.#snap, ...p };
    this.#sync();
  }

  close(): void {
    this.#closed = true;
    this.#clear();
  }

  #load(track: TrackInfo): void {
    this.#o.print(this.#o.header(track));
    const id = track.id;
    this.#o.lyrics(id).then(
      (view) => {
        if (this.#closed || this.#trackId !== id) return;
        this.#lyrics = view;
        if (!view.lines) {
          this.#o.print(
            view.plain
              ? "(no synced lyrics for this track; wv lyrics prints the plain text)"
              : view.instrumental
                ? "(instrumental)"
                : "(no lyrics found)",
          );
        }
        this.#sync();
      },
      (e: unknown) => {
        if (this.#closed || this.#trackId !== id) return;
        this.#o.print(`(couldn't get lyrics: ${e instanceof Error ? e.message : String(e)})`);
      },
    );
  }

  #clear(): void {
    if (this.#timer !== null) this.#clock.clearTimeout(this.#timer);
    this.#timer = null;
  }

  #sync(): void {
    this.#clear();
    const lines = this.#lyrics?.lines;
    const s = this.#snap;
    if (!lines || !s || this.#closed) return;
    const pos = livePosition(s, this.#clock.now()) + this.#lyrics!.offsetMs;
    const idx = currentLine(lines, pos);
    // A seek back to an earlier line prints it again: it's current again.
    if (idx !== this.#printed && idx >= 0) this.#o.print(lines[idx]!.text);
    this.#printed = idx;
    const next = lines[idx + 1];
    if (s.status === "playing" && next)
      this.#timer = this.#clock.setTimeout(() => this.#sync(), Math.max(1, next.atMs - pos));
  }
}

/** Synced lines as text, else the plain text; null when there are no words. */
export function lyricsText(view: LyricsView): string | null {
  if (view.lines) return view.lines.map((l) => l.text).join("\n");
  return view.plain;
}

export const lyrics = (ctx: CliContext) =>
  defineCommand({
    meta: {
      name: "lyrics",
      description: "Print the current track's lyrics, or --follow its synced lines",
    },
    args: {
      follow: {
        type: "boolean",
        description: "keep printing each synced line as it plays, across tracks",
      },
    },
    run: ({ args }) =>
      withDaemon(ctx, async (client) => {
        if (args.follow) {
          if (ctx.out.json)
            throw new CliError("--follow prints text; wv events streams JSON", Exit.usage);
          return streamStdout(async (signal, write) => {
            const follower = new LyricsFollower({
              print: write,
              header: (t) => ctx.out.style("bold", `── ${trackLine(t)}`),
              lyrics: (trackId) => client.call("lyrics.get", { trackId }),
            });
            try {
              await client.subscribe(["player.state", "player.position"], (topic, params) => {
                if (topic === "player.state") follower.state(params as PlayerSnapshot);
                else if (topic === "player.position")
                  follower.position(params as Notifications["player.position"]);
              });
              follower.state(await client.call("player.state", {}));
              const stopped = Promise.withResolvers<void>();
              signal.addEventListener("abort", () => stopped.resolve(), { once: true });
              const how = await Promise.race([
                client.closed.then(() => "closed" as const),
                stopped.promise.then(() => "stopped" as const),
              ]);
              if (how === "closed")
                throw new CliError("the daemon closed the connection", Exit.daemonUnavailable);
            } finally {
              follower.close();
            }
          });
        }
        const s = await client.call("player.state", {});
        if (!s.track) throw new CliError("nothing is playing", Exit.notFound);
        const view = await client.call("lyrics.get", { trackId: s.track.id });
        const text = lyricsText(view);
        if (text === null) {
          throw new CliError(
            view.instrumental
              ? `${trackLine(s.track)} is instrumental`
              : `no lyrics found for ${trackLine(s.track)}`,
            Exit.notFound,
            { trackId: view.trackId, instrumental: view.instrumental },
          );
        }
        if (ctx.out.json) return ctx.out.data({ ...view });
        ctx.out.print(text);
      }),
  });
