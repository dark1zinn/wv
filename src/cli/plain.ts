import { formatClock } from "../core/time.ts";
import type { RpcClient } from "../ipc/client.ts";
import { RpcError } from "../ipc/errors.ts";
import type {
  DownloadEnqueueView,
  DownloadView,
  Notifications,
  PlayerSnapshot,
  QueueItemView,
  SearchHitView,
  TrackInfo,
} from "../ipc/protocol.ts";
import type { HitKind, Params, Topic } from "../ipc/schema.ts";
import { LyricsFollower, lyricsText } from "./commands/lyrics.ts";
import { parseSeek, parseVolume } from "./commands/playback.ts";
import type { CliContext } from "./context.ts";
import { openDaemon, rpcToCliError } from "./daemon-client.ts";
import { CliError, Exit } from "./exit.ts";
import { livePosition } from "./format.ts";
import { matchPlaylistOrGroup, type Named } from "./groups.ts";
import { type ListSpec, type NumberedList, PagedList } from "./plain/list.ts";
import { LineTerminal, type PlainIO } from "./plain/terminal.ts";
import {
  announceTrack,
  hitText,
  jobCounts,
  jobText,
  plural,
  providerLines,
  REPEAT_WORDS,
  SERVICE_NAME,
  stateLine,
  stateLines,
  trackItem,
  trackText,
} from "./plain/text.ts";
import { hitTarget, resolveQuery } from "./resolve.ts";

/**
 * `wv --plain` (PLAN §17.5): a line-oriented interactive mode for screen readers and dumb terminals. A prompt takes
 * commands (`play …`, `pause`, `queue`, …) or numbers picked from the last list shown; the main menu reaches the rest.
 * Track changes and errors are announced as single lines.
 */

export interface PlainOptions {
  io?: PlainIO;
  /** Track changes closer together than this are announced once: skipping five tracks says only the last. */
  coalesceMs?: number;
}

const COALESCE_MS = 400;
const PROMPT = "wv> ";
const TOPICS: Topic[] = ["track.changed", "toast", "player.state", "player.position"];
/** What the client rejects pending calls with when the socket closes. */
const CONNECTION_CLOSED = "daemon connection closed";
const NOT_CONNECTED = "Not connected to the daemon. Type restart to start it again, or quit.";

const TOAST_WORD: Record<Notifications["toast"]["level"], string> = {
  info: "",
  warn: "Warning: ",
  error: "Error: ",
};

interface MenuItem {
  label: string;
  run(): Promise<void> | void;
}

interface Question {
  prompt: string;
  answer(text: string): Promise<void> | void;
}

const HELP = [
  "Commands. Type them at the prompt; numbers pick from the last list shown.",
  "menu: the main menu. back: the list before. more: the next page of a list.",
  "play SONG: play a song, album or artist. play: resume. pause, stop, next, prev.",
  "now: what is playing.",
  "search WORDS, or songs, albums, artists WORDS: search, then pick a number.",
  "queue: show it. queue add SONG, queue next SONG, queue remove 3, queue play 3, queue clear, queue undo.",
  "liked: liked songs. liked play, liked shuffle.",
  "playlists: list them. playlist NAME: play one.",
  "lyrics: the words of this song. lyrics follow: each line as it is sung. lyrics stop.",
  "like, unlike: the playing song, or like SONG.",
  "volume 40, volume up, volume down, mute, seek 1:30, seek +10, seek -10, shuffle on, repeat all.",
  "download: the playing song, or download SONG. downloads: what is downloading.",
  "accounts: which accounts are signed in.",
  "announce off: stop announcing song changes and errors. announce on: start again.",
  "restart: start the daemon again after it stopped.",
  "quit: leave plain mode; the music keeps playing. stop daemon: stop the daemon and the music.",
  "Ctrl-C clears what you typed; twice, or Ctrl-D, quits.",
];

function menu(title: string, items: MenuItem[], hint?: string): NumberedList {
  return PagedList.of(
    {
      title,
      empty: "Nothing here.",
      pageSize: Number.POSITIVE_INFINITY,
      text: (it) => it.label,
      pick: async (it) => {
        await it.run();
      },
      ...(hint ? { hint } : {}),
    },
    items,
  );
}

function onOff(arg: string, name: string): boolean | undefined {
  if (arg === "" || arg === "toggle") return undefined;
  if (arg === "on") return true;
  if (arg === "off") return false;
  throw new CliError(`${name} takes on or off.`, Exit.usage);
}

function hitName(h: SearchHitView): string {
  return h.track ? trackText(h.track) : h.label;
}

function enqueueText(r: DownloadEnqueueView): string {
  const skipped = [
    r.skipped.downloaded > 0 ? `${r.skipped.downloaded} already downloaded` : null,
    r.skipped.active > 0 ? `${r.skipped.active} already waiting` : null,
  ].filter(Boolean);
  const why = skipped.length > 0 ? ` (${skipped.join(", ")})` : "";
  if (r.ids.length === 0) return `Nothing new to download${why}.`;
  return `Queued ${plural(r.ids.length, "download")}${why}. Type downloads to see them.`;
}

class PlainSession {
  readonly #ctx: CliContext;
  /**
   * resolveQuery's ambiguity picker draws with escape sequences on a TTY; in JSON mode it reports the choices instead
   * (CliError data), which plain mode turns into a numbered list.
   */
  readonly #resolveCtx: CliContext;
  readonly #term: LineTerminal;
  readonly #coalesceMs: number;
  readonly #volumeStep: number;
  readonly #commands: Record<string, (rest: string) => Promise<void> | void>;
  #client: RpcClient | null = null;
  /** Set while leaving: the connection closing then is expected, not "lost". */
  #leaving = false;
  #done = false;
  #announce = true;
  /** Track last said (announced or printed by a command); null: stopped; undefined: nothing said yet. */
  #lastTrack: number | null | undefined = undefined;
  #pendingTrack: TrackInfo | null = null;
  #trackTimer: Timer | undefined;
  /** Lists shown, the current one last; `back` goes one down. */
  #lists: NumberedList[] = [];
  #question: Question | null = null;
  #follower: LyricsFollower | null = null;

  constructor(ctx: CliContext, term: LineTerminal, volumeStep: number, coalesceMs: number) {
    this.#ctx = ctx;
    this.#resolveCtx = { ...ctx, globals: { ...ctx.globals, json: true } };
    this.#term = term;
    this.#volumeStep = volumeStep;
    this.#coalesceMs = coalesceMs;
    const simple =
      (method: "player.pause" | "player.toggle" | "player.stop" | "player.next" | "player.prev") =>
      async () =>
        this.#played(await this.#need().call(method, {}));
    this.#commands = {
      help: () => this.#term.say(HELP.join("\n")),
      menu: () => this.#mainMenu(),
      back: () => this.#back(),
      now: () => this.#now(),
      status: () => this.#now(),
      play: (rest) => this.#play(rest),
      resume: () => this.#play(""),
      pause: simple("player.pause"),
      toggle: simple("player.toggle"),
      stop: simple("player.stop"),
      next: simple("player.next"),
      prev: simple("player.prev"),
      previous: simple("player.prev"),
      volume: (rest) => this.#volume(rest),
      mute: (rest) => this.#mute(rest),
      seek: (rest) => this.#seek(rest),
      shuffle: (rest) => this.#shuffle(rest),
      repeat: (rest) => this.#repeat(rest),
      queue: (rest) => this.#queue(rest),
      search: (rest) => this.#search(rest),
      songs: (rest) => this.#search(rest, ["track"]),
      tracks: (rest) => this.#search(rest, ["track"]),
      albums: (rest) => this.#search(rest, ["album"]),
      artists: (rest) => this.#search(rest, ["artist"]),
      liked: (rest) => this.#liked(rest),
      playlists: () => this.#playlists(),
      playlist: (rest) => this.#playlist(rest),
      lyrics: (rest) => this.#lyrics(rest),
      like: (rest) => this.#like(rest, true),
      unlike: (rest) => this.#like(rest, false),
      download: (rest) => this.#download(rest),
      downloads: () => this.#downloads(),
      accounts: () => this.#accounts(),
      announce: (rest) => this.#setAnnounce(rest),
      restart: () => this.#restart(),
      reconnect: () => this.#restart(),
      quit: () => this.#quit(),
      exit: () => this.#quit(),
      q: () => this.#quit(),
    };
  }

  async run(client: RpcClient): Promise<number> {
    await this.#attach(client);
    const term = this.#term;
    term.start();
    try {
      if (term.tty) {
        term.say(
          "wv plain mode. Type help for commands, menu for the menu, quit to leave; the music keeps playing.",
        );
        await this.#guard(() => this.#now());
        await this.#guard(() => this.#mainMenu());
      }
      while (!this.#done) {
        const q = this.#question;
        const ev = await term.read(q ? `${q.prompt} ` : PROMPT);
        if (ev.kind === "eof") break;
        if (ev.kind === "cancel") this.#cancel(ev.hadText);
        else await this.#line(ev.text);
      }
    } finally {
      this.#leaving = true;
      this.#follower?.close();
      clearTimeout(this.#trackTimer);
      this.#client?.close();
      term.close();
      if (term.tty && this.#client) term.say("Bye. The music keeps playing.");
    }
    return Exit.ok;
  }

  async #attach(c: RpcClient): Promise<void> {
    this.#client = c;
    void c.closed.then(() => this.#lost(c));
    await c.subscribe(TOPICS, (topic, params) => this.#notify(c, topic, params));
  }

  #lost(c: RpcClient): void {
    if (this.#client !== c || this.#leaving) return;
    this.#client = null;
    this.#follower?.close();
    this.#follower = null;
    // Always said, even with announcements off: nothing works until it's back.
    this.#term.announce(
      "Lost the connection to the daemon. Type restart to start it again, or quit.",
      "lost",
    );
  }

  #notify(c: RpcClient, topic: string, params: unknown): void {
    if (c !== this.#client) return;
    switch (topic) {
      case "track.changed":
        this.#pendingTrack = (params as Notifications["track.changed"]).track;
        clearTimeout(this.#trackTimer);
        this.#trackTimer = setTimeout(() => this.#sayTrack(), this.#coalesceMs);
        return;
      case "toast": {
        if (!this.#announce) return;
        const t = params as Notifications["toast"];
        this.#term.announce(`${TOAST_WORD[t.level]}${t.text}`, `toast:${t.text}`);
        return;
      }
      case "player.state":
        this.#follower?.state(params as PlayerSnapshot);
        return;
      case "player.position":
        this.#follower?.position(params as Notifications["player.position"]);
    }
  }

  #sayTrack(): void {
    this.#trackTimer = undefined;
    const t = this.#pendingTrack;
    const id = t?.id ?? null;
    // A command that changed track already said what plays.
    if (!this.#announce || id === this.#lastTrack) return;
    this.#lastTrack = id;
    this.#term.announce(announceTrack(t), "track");
  }

  #cancel(hadText: boolean): void {
    if (this.#question) {
      this.#question = null;
      this.#term.say("Canceled.");
    } else if (hadText) this.#term.say("Canceled.");
    else this.#term.say("Press Ctrl-C again to quit. The music keeps playing.");
  }

  async #line(text: string): Promise<void> {
    const t = text.trim();
    const q = this.#question;
    if (q) {
      this.#question = null;
      if (!t) return this.#term.say("Canceled.");
      return this.#guard(() => q.answer(t));
    }
    if (t) await this.#guard(() => this.#command(t));
  }

  /** Run a command; failures become one plain line (the CLI's messages, without exit codes). */
  async #guard(fn: () => Promise<void> | void): Promise<void> {
    const c = this.#client;
    try {
      await fn();
    } catch (e) {
      if (e instanceof RpcError) return this.#term.say(`Error: ${rpcToCliError(e).message}`);
      if (e instanceof CliError) return this.#term.say(e.message);
      const err = e instanceof Error ? e : new Error(String(e));
      if (c && err.message === CONNECTION_CLOSED) return this.#lost(c);
      this.#term.say(`Error: ${err.message}`);
    }
  }

  #need(): RpcClient {
    if (!this.#client) throw new CliError(NOT_CONNECTED, Exit.daemonUnavailable);
    return this.#client;
  }

  #command(text: string): Promise<void> | void {
    if (/^\d+$/.test(text)) return this.#choose(Number(text));
    const lower = text.toLowerCase().replace(/\s+/g, " ");
    if (lower === "more" || lower === "next page") return this.#page("more");
    if (lower === "previous page" || lower === "prev page") return this.#page("previous");
    if (lower === "stop daemon") return this.#stopDaemon();
    const sp = text.search(/\s/);
    const word = (sp < 0 ? text : text.slice(0, sp)).toLowerCase();
    const rest = sp < 0 ? "" : text.slice(sp + 1).trim();
    const run = Object.hasOwn(this.#commands, word) ? this.#commands[word] : undefined;
    if (!run) return this.#term.say(`Unknown command: ${word}. Type help for the commands.`);
    return run(rest);
  }

  #ask(prompt: string, answer: Question["answer"]): void {
    this.#question = { prompt, answer };
    // On a TTY the prompt asks; over a pipe nothing is prompted, so the question is a line of the transcript.
    if (!this.#term.tty) this.#term.say(prompt);
  }

  // Lists

  async #open(list: NumberedList): Promise<void> {
    this.#lists.push(list);
    if (this.#lists.length > 20) this.#lists.shift();
    this.#term.say((await list.show()).join("\n"));
  }

  async #choose(n: number): Promise<void> {
    const list = this.#lists.at(-1);
    if (!list) return this.#term.say("There is no list to pick from. Type menu for the menu.");
    const problem = await list.choose(n);
    if (problem) this.#term.say(problem);
  }

  async #page(dir: "more" | "previous"): Promise<void> {
    const list = this.#lists.at(-1);
    if (!list) return this.#term.say("There is no list open. Type menu for the menu.");
    this.#term.say((dir === "more" ? await list.more() : await list.previous()).join("\n"));
  }

  async #back(): Promise<void> {
    if (this.#lists.length <= 1) return this.#mainMenu();
    this.#lists.pop();
    this.#term.say((await this.#lists.at(-1)!.again()).join("\n"));
  }

  #mainMenu(): Promise<void> {
    this.#lists = [];
    return this.#open(
      menu(
        "Main menu:",
        [
          { label: "What is playing", run: () => this.#now() },
          {
            label: "Play a song, album or artist",
            run: () => this.#ask("Play what?", (t) => this.#play(t)),
          },
          { label: "Search", run: () => this.#ask("Search for what?", (t) => this.#search(t)) },
          { label: "Queue", run: () => this.#queue("") },
          { label: "Liked songs", run: () => this.#liked("") },
          { label: "Playlists", run: () => this.#playlists() },
          { label: "Lyrics of this song", run: () => this.#lyrics("") },
          {
            label: "Playback controls: pause, skip, volume, seek, shuffle, repeat",
            run: () => this.#open(this.#controls()),
          },
          { label: "Downloads", run: () => this.#downloads() },
          { label: "Accounts", run: () => this.#accounts() },
          { label: "Help: all commands", run: () => this.#term.say(HELP.join("\n")) },
          { label: "Quit; the music keeps playing", run: () => this.#quit() },
          { label: "Stop the daemon and the music", run: () => this.#stopDaemon() },
        ],
        "Type a number, or a command such as play, pause or next.",
      ),
    );
  }

  #controls(): NumberedList {
    const simple =
      (method: "player.toggle" | "player.next" | "player.prev" | "player.stop") => async () =>
        this.#played(await this.#need().call(method, {}));
    return menu(
      "Playback controls:",
      [
        { label: "Play or pause", run: simple("player.toggle") },
        { label: "Next track", run: simple("player.next") },
        { label: "Previous track", run: simple("player.prev") },
        { label: "Volume up", run: () => this.#volume("up") },
        { label: "Volume down", run: () => this.#volume("down") },
        {
          label: "Set the volume",
          run: () => this.#ask("Volume, 0 to 100?", (t) => this.#volume(t)),
        },
        { label: "Mute or unmute", run: () => this.#mute("") },
        { label: "Forward 10 seconds", run: () => this.#seek("+10") },
        { label: "Back 10 seconds", run: () => this.#seek("-10") },
        {
          label: "Go to a time",
          run: () => this.#ask("Go to what time, like 1:30?", (t) => this.#seek(t)),
        },
        { label: "Shuffle on or off", run: () => this.#shuffle("") },
        { label: "Repeat: off, this track, or the queue", run: () => this.#repeat("") },
        { label: "Stop playback", run: simple("player.stop") },
      ],
      "Type a number. Type back for the main menu.",
    );
  }

  // Playback

  /** Say what plays after a command changed it, so the announcement of the same change is skipped. */
  #played(s: PlayerSnapshot): void {
    this.#lastTrack = s.track?.id ?? null;
    this.#term.say(stateLine(s));
  }

  async #now(): Promise<void> {
    const s = await this.#need().call("player.state", {});
    this.#lastTrack = s.track?.id ?? null;
    this.#term.say(stateLines(s).join("\n"));
  }

  async #play(query: string): Promise<void> {
    const c = this.#need();
    if (!query) return this.#played(await c.call("player.play", {}));
    await this.#withHit(query, undefined, "play", (h) => this.#playHit(h));
  }

  async #playHit(h: SearchHitView): Promise<void> {
    this.#played(await this.#need().call("player.play", { target: hitTarget(h) }));
  }

  /**
   * Resolve `query` the way `wv play` does and run `act` on the hit. Several close matches become a numbered list
   * whose pick runs `act`, so `play paper` then `2` works from the keyboard and from a script alike.
   */
  async #withHit(
    query: string,
    kinds: HitKind[] | undefined,
    verb: string,
    act: (h: SearchHitView) => Promise<void>,
  ): Promise<void> {
    let hit: SearchHitView;
    try {
      hit = await resolveQuery(this.#resolveCtx, this.#need(), query, kinds);
    } catch (e) {
      const choices =
        e instanceof CliError && e.exit === Exit.ambiguous ? e.data?.choices : undefined;
      if (!Array.isArray(choices)) throw e;
      return this.#open(
        PagedList.of<SearchHitView>(
          {
            title: `Several matches for "${query}":`,
            empty: `Nothing matches "${query}".`,
            hint: `Type a number to ${verb} it.`,
            text: (h) =>
              `${h.kind === "track" ? "" : `${h.kind} `}${h.label}${h.source === "ytmusic" ? ", on YouTube Music" : ""}`,
            pick: act,
          },
          choices as SearchHitView[],
        ),
      );
    }
    await act(hit);
  }

  async #volume(arg: string): Promise<void> {
    const c = this.#need();
    let s: PlayerSnapshot;
    if (arg === "") s = await c.call("player.state", {});
    else {
      const params = parseVolume(arg, this.#volumeStep);
      if (!params)
        return this.#term.say("Volume takes a number from 0 to 100, +N, -N, up or down.");
      s = await c.call("player.volume", params);
    }
    this.#term.say(`Volume ${s.volume} percent${s.muted ? ", muted" : ""}.`);
  }

  async #mute(arg: string): Promise<void> {
    const on = onOff(arg, "mute");
    const s = await this.#need().call("player.mute", on === undefined ? {} : { on });
    this.#term.say(s.muted ? "Muted." : `Sound on, volume ${s.volume} percent.`);
  }

  async #seek(arg: string): Promise<void> {
    const params = parseSeek(arg);
    if (!params) return this.#term.say("Seek takes a time like 1:30, +10 or -10 seconds, or 50%.");
    const s = await this.#need().call("player.seek", params);
    const dur = s.durationMs !== null ? formatClock(s.durationMs) : "unknown length";
    this.#term.say(`At ${formatClock(livePosition(s))} of ${dur}.`);
  }

  async #shuffle(arg: string): Promise<void> {
    const on = onOff(arg, "shuffle");
    const s = await this.#need().call("player.shuffle", on === undefined ? {} : { on });
    this.#term.say(`Shuffle ${s.shuffle ? "on" : "off"}.`);
  }

  async #repeat(arg: string): Promise<void> {
    const words: Record<string, "off" | "one" | "all" | "cycle"> = {
      "": "cycle",
      off: "off",
      one: "one",
      track: "one",
      all: "all",
      queue: "all",
    };
    const mode = Object.hasOwn(words, arg) ? words[arg] : undefined;
    if (!mode) return this.#term.say("Repeat takes off, one (this track) or all (the queue).");
    const s = await this.#need().call("player.repeat", { mode });
    const text = REPEAT_WORDS[s.repeat];
    this.#term.say(`${text[0]!.toUpperCase()}${text.slice(1)}.`);
  }

  // Queue

  async #queue(rest: string): Promise<void> {
    const c = this.#need();
    const sp = rest.search(/\s/);
    const sub = (sp < 0 ? rest : rest.slice(0, sp)).toLowerCase();
    const arg = sp < 0 ? "" : rest.slice(sp + 1).trim();
    switch (sub) {
      case "":
      case "list":
        return this.#showQueue();
      case "add":
      case "next": {
        if (!arg) return this.#term.say(`Type queue ${sub} and what to add.`);
        const position = sub === "next" ? "next" : "end";
        return this.#withHit(arg, undefined, "add", (h) => this.#addHit(h, position));
      }
      case "remove":
      case "rm": {
        const { items } = await c.call("queue.list", {});
        const indices: number[] = [];
        for (const a of arg.split(/[\s,]+/).filter(Boolean)) {
          const n = Number(a);
          if (!Number.isInteger(n) || n < 1 || n > items.length)
            return this.#term.say(
              items.length === 0
                ? "The queue is empty."
                : `Queue positions go from 1 to ${items.length}.`,
            );
          indices.push(n - 1);
        }
        if (indices.length === 0) return this.#term.say("Type queue remove and a position.");
        const view = await c.call("queue.remove", { indices });
        return this.#term.say(
          `Removed ${plural(new Set(indices).size, "track")}. ${plural(view.items.length, "track")} left.`,
        );
      }
      case "play": {
        const n = Number(arg);
        const { items } = await c.call("queue.list", {});
        if (!Number.isInteger(n) || n < 1 || n > items.length)
          return this.#term.say(
            items.length === 0
              ? "The queue is empty."
              : `Queue positions go from 1 to ${items.length}.`,
          );
        return this.#played(await c.call("player.play", { index: n - 1 }));
      }
      case "clear":
        await c.call("queue.clear", {});
        return this.#term.say("The queue is empty now.");
      case "undo":
      case "redo": {
        const view = await c.call(sub === "undo" ? "queue.undo" : "queue.redo", {});
        return this.#term.say(
          `${sub === "undo" ? "Undone" : "Redone"}. ${plural(view.items.length, "track")} in the queue.`,
        );
      }
      default:
        return this.#term.say(
          "Queue takes add, next, remove, play, clear, undo or redo. Type queue to see it.",
        );
    }
  }

  async #showQueue(): Promise<void> {
    const view = await this.#need().call("queue.list", {});
    const current = view.index >= 0 ? ` Number ${view.index + 1} is the current one.` : "";
    await this.#open(
      PagedList.of<QueueItemView>(
        {
          title: `Queue, ${plural(view.items.length, "track")}.${current}`,
          empty: "The queue is empty.",
          hint: "Type a number to play it or remove it.",
          text: (it) => `${trackItem(it.track)}${it.index === view.index ? ", current" : ""}`,
          pick: (it) => this.#open(this.#queueItemMenu(it)),
        },
        view.items,
      ),
    );
  }

  #queueItemMenu(it: QueueItemView): NumberedList {
    /** The queue may have changed since it was listed: act only if the item is still where it was. */
    const still = async (): Promise<boolean> => {
      const { items } = await this.#need().call("queue.list", {});
      if (items[it.index]?.track.id === it.track.id) return true;
      this.#term.say("The queue changed. Type queue to see it again.");
      return false;
    };
    return menu(`${trackText(it.track)}:`, [
      {
        label: "Play it",
        run: async () => {
          if (await still())
            this.#played(await this.#need().call("player.play", { index: it.index }));
        },
      },
      {
        label: "Remove it from the queue",
        run: async () => {
          if (!(await still())) return;
          const view = await this.#need().call("queue.remove", { indices: [it.index] });
          this.#term.say(
            `Removed ${trackText(it.track)}. ${plural(view.items.length, "track")} left.`,
          );
        },
      },
    ]);
  }

  async #addHit(h: SearchHitView, position: "next" | "end"): Promise<void> {
    const view = await this.#need().call("queue.add", { target: hitTarget(h), position });
    this.#term.say(
      `Added ${hitName(h)} ${position === "next" ? "to play next" : "to the end of the queue"}. ${plural(view.items.length, "track")} in the queue.`,
    );
  }

  // Search, liked songs, playlists

  async #search(query: string, kinds?: HitKind[]): Promise<void> {
    if (!query) return this.#term.say("Search for what? For example: search harbor lights.");
    const { hits } = await this.#need().call("library.search", {
      q: query,
      limit: 50,
      ...(kinds ? { types: kinds } : {}),
    });
    await this.#open(
      PagedList.of<SearchHitView>(
        {
          title: `Results for "${query}":`,
          empty: `Nothing found for "${query}".`,
          hint: "Type a number for what to do with it.",
          text: hitText,
          pick: (h) => this.#open(this.#hitMenu(h)),
        },
        hits,
      ),
    );
  }

  #hitMenu(h: SearchHitView): NumberedList {
    const items: MenuItem[] = [
      { label: "Play it now", run: () => this.#playHit(h) },
      { label: "Play it next", run: () => this.#addHit(h, "next") },
      { label: "Add it to the end of the queue", run: () => this.#addHit(h, "end") },
    ];
    const id = h.id;
    if ((h.kind === "album" || h.kind === "artist") && id !== undefined) {
      const kind = h.kind;
      items.push({
        label: "Show its tracks",
        run: () =>
          this.#open(
            this.#trackList({
              title: `Tracks of ${h.label}:`,
              load: (offset, limit) =>
                this.#need().call("library.tracks", { view: kind, id, offset, limit }),
              target: { kind, id },
            }),
          ),
      });
    }
    if (h.kind === "track") items.push({ label: "Like it", run: () => this.#likeHit(h, true) });
    items.push({
      label: "Download it",
      run: async () =>
        this.#term.say(
          enqueueText(await this.#need().call("downloads.enqueue", { target: hitTarget(h) })),
        ),
    });
    const kind = h.kind === "album" ? "Album " : h.kind === "artist" ? "Artist " : "";
    return menu(`${kind}${hitName(h)}:`, items);
  }

  /** A track list (liked, an album, a playlist): picking a track plays the whole list from there. */
  #trackList(o: {
    title: string;
    empty?: string;
    load: ListSpec<{ track: TrackInfo }>["load"];
    target: NonNullable<NonNullable<Params<"player.play">>["target"]>;
  }): NumberedList {
    return new PagedList<{ track: TrackInfo }>({
      title: o.title,
      empty: o.empty ?? "No tracks.",
      hint: "Type a number to play from that track.",
      load: o.load,
      text: (it) => trackItem(it.track),
      pick: async (_it, index) =>
        this.#played(
          await this.#need().call("player.play", { target: o.target, startIndex: index }),
        ),
    });
  }

  async #liked(rest: string): Promise<void> {
    const c = this.#need();
    const sub = rest.toLowerCase();
    if (sub === "play" || sub === "shuffle")
      return this.#played(
        await c.call("player.play", {
          target: { liked: true },
          ...(sub === "shuffle" ? { shuffle: true } : {}),
        }),
      );
    if (sub !== "") return this.#term.say("Liked takes play or shuffle. Type liked to list them.");
    await this.#open(
      this.#trackList({
        title: "Liked songs, newest first:",
        empty: "No liked songs yet. Sign in with wv login, then run wv sync, in a shell.",
        load: (offset, limit) => c.call("library.tracks", { view: "liked", offset, limit }),
        target: { liked: true },
      }),
    );
  }

  async #playlists(): Promise<void> {
    const { playlists, groups } = await this.#need().call("playlists.list", {});
    const items: Named[] = [
      ...groups.map((group) => ({ group })),
      ...playlists.map((playlist) => ({ playlist })),
    ];
    await this.#open(
      PagedList.of<Named>(
        {
          title: `Playlists, ${items.length}:`,
          empty: "No playlists yet. Sign in with wv login, then run wv sync, in a shell.",
          hint: "Type a number for what to do with it.",
          text: (it) => {
            if ("group" in it) {
              const services = [...new Set(it.group.members.map((m) => SERVICE_NAME[m.service]))];
              return `${it.group.name}, ${plural(it.group.trackCount, "track")}, linked on ${services.join(" and ")}`;
            }
            const p = it.playlist;
            return `${p.name}, ${plural(p.trackCount ?? p.itemCount, "track")}, on ${SERVICE_NAME[p.service]}`;
          },
          pick: (it) => this.#open(this.#playlistMenu(it)),
        },
        items,
      ),
    );
  }

  #playlistMenu(it: Named): NumberedList {
    const target = "group" in it ? { group: it.group.id } : { playlist: it.playlist.id };
    const name = "group" in it ? it.group.name : it.playlist.name;
    const play = (shuffle: boolean) => async () =>
      this.#played(
        await this.#need().call("player.play", { target, ...(shuffle ? { shuffle } : {}) }),
      );
    return menu(`${name}:`, [
      { label: "Play it", run: play(false) },
      { label: "Shuffle it", run: play(true) },
      {
        label: "Add it to the end of the queue",
        run: async () => {
          const view = await this.#need().call("queue.add", { target, position: "end" });
          this.#term.say(`Added ${name}. ${plural(view.items.length, "track")} in the queue.`);
        },
      },
      {
        label: "Show its tracks",
        run: () =>
          this.#open(
            this.#trackList({
              title: `Tracks of ${name}:`,
              load: (offset, limit) =>
                this.#need().call("playlists.get", {
                  ...("group" in it ? { groupId: it.group.id } : { id: it.playlist.id }),
                  offset,
                  limit,
                }),
              target,
            }),
          ),
      },
      {
        label: "Download it",
        run: async () =>
          this.#term.say(enqueueText(await this.#need().call("downloads.enqueue", { target }))),
      },
    ]);
  }

  async #playlist(name: string): Promise<void> {
    if (!name) return this.#playlists();
    const { playlists, groups } = await this.#need().call("playlists.list", {});
    const hits = matchPlaylistOrGroup(playlists, groups, name);
    const play = async (it: Named) =>
      this.#played(
        await this.#need().call("player.play", {
          target: "group" in it ? { group: it.group.id } : { playlist: it.playlist.id },
        }),
      );
    if (hits.length === 0) return this.#term.say(`No playlist matches "${name}".`);
    if (hits.length === 1) return play(hits[0]!);
    await this.#open(
      PagedList.of<Named>(
        {
          title: `Several playlists match "${name}":`,
          empty: "",
          hint: "Type a number to play it.",
          text: (it) =>
            "group" in it
              ? `${it.group.name}, linked group`
              : `${it.playlist.name}, on ${SERVICE_NAME[it.playlist.service]}`,
          pick: play,
        },
        hits,
      ),
    );
  }

  // Lyrics, likes, downloads, accounts

  async #lyrics(rest: string): Promise<void> {
    const c = this.#need();
    const sub = rest.toLowerCase();
    if (sub === "stop") {
      if (!this.#follower) return this.#term.say("Not following lyrics.");
      this.#follower.close();
      this.#follower = null;
      return this.#term.say("Stopped following the lyrics.");
    }
    if (sub === "follow") {
      if (this.#follower) return this.#term.say("Already following. Type lyrics stop to stop.");
      const follower = new LyricsFollower({
        // Blank lines between verses would be announced as empty lines.
        print: (line) => {
          if (line.trim()) this.#term.announce(line);
        },
        header: (t) => `Lyrics of ${trackText(t)}:`,
        lyrics: (trackId) => c.call("lyrics.get", { trackId }),
      });
      this.#follower = follower;
      this.#term.say("Following the lyrics, a line at a time. Type lyrics stop to stop.");
      follower.state(await c.call("player.state", {}));
      return;
    }
    if (sub !== "") return this.#term.say("Lyrics takes follow or stop.");
    const s = await c.call("player.state", {});
    if (!s.track) return this.#term.say("Nothing is playing.");
    const view = await c.call("lyrics.get", { trackId: s.track.id });
    const text = lyricsText(view);
    if (text === null)
      return this.#term.say(
        view.instrumental
          ? `${trackText(s.track)} is instrumental.`
          : `No lyrics found for ${trackText(s.track)}.`,
      );
    const lines = text.split("\n").filter((l) => l.trim());
    this.#term.say([`Lyrics of ${trackText(s.track)}:`, ...lines].join("\n"));
  }

  async #like(query: string, on: boolean): Promise<void> {
    if (!query) return this.#likeResult(null, on, { on, current: true });
    await this.#withHit(query, ["track"], on ? "like" : "unlike", (h) => this.#likeHit(h, on));
  }

  async #likeHit(h: SearchHitView, on: boolean): Promise<void> {
    const t = hitTarget(h);
    let target: Params<"library.like">["target"];
    if ("kind" in t && t.kind === "track") target = { kind: "track", id: t.id };
    else if ("ref" in t && t.ref.startsWith("ytmusic:track:")) target = { ref: t.ref };
    else return this.#term.say(`${hitName(h)} isn't a song; only songs can be liked.`);
    await this.#likeResult(h, on, { on, target });
  }

  async #likeResult(
    h: SearchHitView | null,
    on: boolean,
    params: Params<"library.like">,
  ): Promise<void> {
    const r = await this.#need().call("library.like", params);
    const what = h ? hitName(h) : "the playing song";
    const verb = on ? "Liked" : "Unliked";
    const done = r.services
      .filter((s) => s.ok && s.unresolved < r.trackIds.length)
      .map((s) => SERVICE_NAME[s.service]);
    const lines: string[] = [];
    if (r.services.length === 0)
      lines.push(`Nothing changed: no account is set to receive likes (likes.write_to).`);
    else if (done.length > 0) lines.push(`${verb} ${what} on ${done.join(" and ")}.`);
    for (const s of r.services) {
      if (!s.ok) lines.push(`${SERVICE_NAME[s.service]} failed: ${s.error ?? "unknown error"}.`);
      else if (s.unresolved > 0)
        lines.push(
          `No sure match on ${SERVICE_NAME[s.service]}; run wv sync issues in a shell to fix it.`,
        );
    }
    this.#term.say(lines.join("\n"));
  }

  async #download(query: string): Promise<void> {
    const c = this.#need();
    if (!query)
      return this.#term.say(enqueueText(await c.call("downloads.enqueue", { current: true })));
    await this.#withHit(query, undefined, "download", async (h) =>
      this.#term.say(enqueueText(await c.call("downloads.enqueue", { target: hitTarget(h) }))),
    );
  }

  async #downloads(): Promise<void> {
    const { jobs, counts } = await this.#need().call("downloads.list", {});
    await this.#open(
      PagedList.of<DownloadView>(
        {
          title: jobCounts(counts),
          empty: "No downloads.",
          hint: "Type a number to cancel or retry it.",
          text: jobText,
          pick: async (j) => {
            const c = this.#need();
            if (j.status === "queued" || j.status === "running") {
              await c.call("downloads.cancel", { ids: [j.id] });
              return this.#term.say(
                `Canceled the download of ${j.track ? trackText(j.track) : `track ${j.trackId}`}.`,
              );
            }
            if (j.status === "failed" || j.status === "canceled") {
              await c.call("downloads.retry", { ids: [j.id] });
              return this.#term.say(
                `Trying ${j.track ? trackText(j.track) : `track ${j.trackId}`} again.`,
              );
            }
            this.#term.say(`${jobText(j)}.${j.path ? ` Saved as ${j.path}.` : ""}`);
          },
        },
        jobs,
      ),
    );
  }

  async #accounts(): Promise<void> {
    const { providers } = await this.#need().call("providers.list", {});
    this.#term.say(
      [
        ...providers.flatMap(providerLines),
        "To sign in or out, run wv login or wv logout in a shell.",
      ].join("\n"),
    );
  }

  // Session

  #setAnnounce(arg: string): void {
    const on = arg === "" ? undefined : onOff(arg, "announce");
    if (on !== undefined) this.#announce = on;
    this.#term.say(
      this.#announce
        ? "Announcements are on: song changes and errors are said as they happen."
        : "Announcements are off. Type announce on to hear song changes and errors again.",
    );
  }

  async #restart(): Promise<void> {
    if (this.#client) return this.#term.say("The daemon is running.");
    this.#term.say("Starting the daemon.");
    try {
      await this.#attach(await openDaemon(this.#ctx, "cli"));
    } catch (e) {
      if (e instanceof CliError) return this.#term.say(`Couldn't start the daemon: ${e.message}`);
      throw e;
    }
    this.#term.say("Connected to the daemon again.");
    await this.#now();
  }

  #quit(): void {
    this.#done = true;
  }

  async #stopDaemon(): Promise<void> {
    const c = this.#need();
    this.#leaving = true;
    try {
      await c.call("system.shutdown", {});
    } catch (e) {
      this.#leaving = false;
      throw e;
    }
    c.close();
    this.#client = null;
    this.#done = true;
    this.#term.say("Stopped the daemon and the music.");
  }
}

/**
 * Run plain mode until `quit`, Ctrl-C twice or the end of input; returns the exit code. The music keeps playing
 * after it ends. Over a pipe, each input line is a command, so `printf 'play harbor\nnow\n' | wv --plain` works.
 */
export async function runPlain(ctx: CliContext, opts: PlainOptions = {}): Promise<number> {
  const io = opts.io ?? { input: process.stdin, output: process.stdout };
  const term = new LineTerminal(io);
  let client: RpcClient;
  try {
    client = await openDaemon(ctx, "cli");
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    term.say(`Can't reach the daemon: ${e.message}`);
    return e.exit;
  }
  const config = await ctx.config();
  const session = new PlainSession(
    ctx,
    term,
    config.playback.volume_step,
    opts.coalesceMs ?? COALESCE_MS,
  );
  return session.run(client);
}
