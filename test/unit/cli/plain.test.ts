import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { CliContext } from "../../../src/cli/context.ts";
import { Exit } from "../../../src/cli/exit.ts";
import { createOut } from "../../../src/cli/output.ts";
import { currentLine } from "../../../src/cli/commands/lyrics.ts";
import { runPlain } from "../../../src/cli/plain.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { TrackInfo } from "../../../src/ipc/protocol.ts";
import { type FakeDaemon, type FakeState, startFakeDaemon } from "../../fakes/daemon.ts";
import { lyricsFor } from "../../fixtures/tui/library.ts";

const PROMPT = "wv> ";
const ESC = "\u001b";

interface Harness {
  d: FakeDaemon;
  socket: string;
  /** Everything written so far, raw. */
  readonly out: string;
  /** Output written since the last `mark()`. */
  since(): string;
  mark(): void;
  /** Raw keys (TTY) or raw text (pipe). */
  type(s: string): void;
  /** A line and Enter: `\r` on a TTY (raw mode), `\n` in a pipe. */
  line(s: string): void;
  waitFor(text: string | RegExp): Promise<void>;
  /** Wait for a fresh prompt after the mark (TTY). */
  prompt(): Promise<void>;
  end(): void;
  done: Promise<number>;
  rawModes: boolean[];
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function info(d: FakeDaemon, id: number): TrackInfo {
  const { albumId: _a, no: _n, instrumental: _i, ...t } = d.state.lib.tracks[id - 1]!;
  return t;
}

async function start(
  o: { tty?: boolean; seed?: (s: FakeState) => void; script?: string } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "wv-plain-"));
  const socket = join(dir, "wvd.sock");
  let d = await startFakeDaemon({ socket, ...(o.seed ? { seed: o.seed } : {}) });
  cleanups.push(() => {
    d.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const input = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (on: boolean) => void;
  };
  const rawModes: boolean[] = [];
  if (o.tty) {
    input.isTTY = true;
    input.setRawMode = (on) => void rawModes.push(on);
  }
  let out = "";
  let markAt = 0;
  const globals = {
    json: false,
    color: "never" as const,
    quiet: false,
    verbose: false,
    noDaemon: true,
    socket,
  };
  const ctx: CliContext = {
    globals,
    out: createOut(globals, {
      stdout: { write: () => true },
      stderr: { write: () => true },
      env: {},
    }),
    paths: resolvePaths({ env: { HOME: dir } }),
    env: {},
    config: async () => defaultConfig,
  };
  if (o.script !== undefined) {
    input.write(o.script);
    input.end();
  }
  const done = runPlain(ctx, {
    io: { input, output: { write: (s: string) => void (out += s) } },
    coalesceMs: 30,
  });
  const waitFor = async (text: string | RegExp) => {
    const deadline = Date.now() + 3000;
    const hit = () => {
      const s = out.slice(markAt);
      return typeof text === "string" ? s.includes(text) : text.test(s);
    };
    while (!hit()) {
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${String(text)}; got:\n${out.slice(markAt)}`);
      await Bun.sleep(5);
    }
  };
  return {
    get d() {
      return d;
    },
    set d(v) {
      d = v;
    },
    socket,
    get out() {
      return out;
    },
    since: () => out.slice(markAt),
    mark: () => {
      markAt = out.length;
    },
    type: (s) => void input.write(s),
    line: (s) => void input.write(`${s}${o.tty ? "\r" : "\n"}`),
    waitFor,
    prompt: () => waitFor(new RegExp(`${PROMPT}$`)),
    end: () => void input.end(),
    done,
    rawModes,
  } as Harness;
}

/** Type a line at a fresh prompt and wait for the next prompt; returns what was written in between. */
async function cmd(h: Harness, line: string): Promise<string> {
  h.mark();
  h.line(line);
  await h.waitFor(new RegExp(`\\n${PROMPT}$`));
  return h.since();
}

describe("wv --plain over a pipe", () => {
  test("runs a script of commands with no prompts and exits 0 at the end of input", async () => {
    const h = await start({
      script: "now\nplay undertow\nvolume 40\nshuffle on\nrepeat one\nseek 1:00\nnext\n",
    });
    expect(await h.done).toBe(Exit.ok);
    expect(h.out).toBe(
      [
        "Paused: Harbor Lights at 4AM by Lumen Harbor, from Tidal Memory.",
        "1:03 of 4:11, track 2 of 6.",
        "Volume 70 percent, shuffle off, repeat the queue.",
        "Playing: Undertow by Lumen Harbor.",
        "Volume 40 percent.",
        "Shuffle on.",
        "Repeat this track.",
        "At 1:00 of 3:18.",
        // The queue is just Undertow now: next goes on to the autoplay suggestions.
        "Playing: Neon Monsoon by Kenji Arashi.",
        "",
      ].join("\n"),
    );
    expect(h.d.state.volume).toBe(40);
    expect(h.d.state.repeat).toBe("one");
  });

  test("an ambiguous query lists the matches and a number picks one", async () => {
    const h = await start({ script: "play paper\n2\n" });
    expect(await h.done).toBe(Exit.ok);
    const lines = h.out.split("\n");
    expect(lines[0]).toBe('Several matches for "paper":');
    const second = lines.find((l) => l.startsWith("2. "))!;
    expect(second).toBeDefined();
    const play = h.d.calls.filter((c) => c.method === "player.play");
    expect(play).toHaveLength(1);
    expect(lines.at(-2)).toMatch(/^Playing: /);
    // The second choice is what played.
    const played = h.d.snapshot().track!;
    expect(second).toContain(played.title);
  });

  test("long lists come in pages; numbers keep counting across pages", async () => {
    const h = await start({
      seed: (s) => {
        s.queue = s.lib.tracks.slice(0, 25).map((t) => t.id);
      },
      script: "queue\nmore\n15\n1\nmore\nmore\n",
    });
    expect(await h.done).toBe(Exit.ok);
    const out = h.out;
    expect(out).toContain("Queue, 25 tracks. Number 2 is the current one.\n1. Saltwater Lines");
    expect(out).toContain("Page 1 of 3. Type more for the next page.");
    expect(out).toContain("\n11. ");
    expect(out).toContain("Page 2 of 3. Type more for the next page.");
    // 15 opens what to do with the 15th track; 1 plays it.
    const fifteenth = info(h.d, 15);
    expect(out).toContain(`${fifteenth.title} by ${fifteenth.artists[0]}:\n1. Play it\n2. Remove`);
    expect(h.d.state.index).toBe(14);
    expect(out).toContain(`Playing: ${fifteenth.title}`);
    // "more" goes on paging the list shown last: the two-item menu has no next page.
    expect(out).toContain("That was the last page.");
  });

  test("never writes an escape sequence, even for titles that carry one", async () => {
    const h = await start({
      seed: (s) => {
        s.lib.tracks[1]!.title = `Bad${ESC}[2J${ESC}]0;x\u0007Title`;
      },
      script:
        "now\nqueue\nhelp\nmenu\nsearch harbor\nliked\nplaylists\ndownloads\naccounts\nlyrics\n",
    });
    expect(await h.done).toBe(Exit.ok);
    expect(h.out).toContain("Paused: Bad[2J]0;xTitle by Lumen Harbor");
    expect(h.out).not.toContain(ESC);
    const controls = [...h.out].filter((ch) => {
      const c = ch.codePointAt(0)!;
      return c !== 10 && (c < 32 || (c >= 0x7f && c <= 0x9f));
    });
    expect(controls).toEqual([]);
  });

  test("unknown commands and bad arguments get one plain line", async () => {
    const h = await start({ script: "frobnicate\nvolume loud\nqueue play 99\n7\n" });
    expect(await h.done).toBe(Exit.ok);
    expect(h.out).toBe(
      [
        "Unknown command: frobnicate. Type help for the commands.",
        "Volume takes a number from 0 to 100, +N, -N, up or down.",
        "Queue positions go from 1 to 6.",
        "There is no list to pick from. Type menu for the menu.",
        "",
      ].join("\n"),
    );
    expect(h.d.mutations()).toHaveLength(0);
  });

  test("daemon errors are said, not thrown", async () => {
    const h = await start({
      seed: (s) => s.failures.set("player.next", "YouTube Music is rate limiting"),
      script: "next\nnow\n",
    });
    expect(await h.done).toBe(Exit.ok);
    expect(h.out.split("\n")[0]).toBe("Error: YouTube Music is rate limiting");
    expect(h.out).toContain("Paused: Harbor Lights");
  });
});

describe("wv --plain on a terminal", () => {
  test("shows the menu, takes numbers, asks questions at the prompt and leaves the music on quit", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    expect(h.out).toStartWith("wv plain mode.");
    expect(h.out).toContain("Main menu:\n1. What is playing\n2. Play a song, album or artist\n");
    expect(h.rawModes).toEqual([true]);

    expect(await cmd(h, "4")).toContain("Queue, 6 tracks. Number 2 is the current one.");
    expect(await cmd(h, "back")).toContain("Main menu:");
    // A question replaces the prompt; the answer isn't read as a command.
    h.mark();
    h.line("2");
    await h.waitFor(/Play what\? $/);
    expect(await cmd(h, "undertow")).toContain("Playing: Undertow by Lumen Harbor.\nwv> ");
    expect(h.d.snapshot().track!.title).toBe("Undertow");

    h.mark();
    h.line("quit");
    expect(await h.done).toBe(Exit.ok);
    expect(h.since()).toBe("quit\nBye. The music keeps playing.\n");
    expect(h.d.calls.some((c) => c.method === "system.shutdown")).toBe(false);
    expect(h.rawModes).toEqual([true, false]);
    expect(h.out).not.toContain(ESC);
  });

  test("an announcement waits while a line is half typed, then comes before the result", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    h.mark();
    h.type("vol");
    await h.waitFor("vol");
    h.d.emit("toast", { level: "error", text: "stream failed" });
    h.d.emit("track.changed", { track: info(h.d, 3), index: 2 });
    // Notifications come over a real socket and a held one leaves no trace to wait for; give them time to arrive.
    await Bun.sleep(100);
    // Nothing broke into the typed text.
    expect(h.since()).toBe("vol");
    h.type("ume 30\r");
    await h.waitFor(/\nwv> $/);
    expect(h.since()).toBe(
      "volume 30\nError: stream failed\nNow playing: Undertow by Lumen Harbor.\nVolume 30 percent.\nwv> ",
    );
  });

  test("idle at the prompt, an announcement gets its own line and a fresh prompt; rapid skips say one track", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    h.mark();
    for (const id of [3, 4, 5]) h.d.emit("track.changed", { track: info(h.d, id), index: id - 1 });
    await h.waitFor(/\nwv> $/);
    // Real socket: a second announcement would arrive within this; there is no event for "none came".
    await Bun.sleep(80);
    expect(h.since()).toBe("\nNow playing: Low Tide Choir by Lumen Harbor.\nwv> ");

    expect(await cmd(h, "announce off")).toContain("Announcements are off.");
    h.mark();
    h.d.emit("track.changed", { track: info(h.d, 6), index: 5 });
    h.d.emit("toast", { level: "warn", text: "slow network" });
    await Bun.sleep(80);
    expect(h.since()).toBe("");
  });

  test("a command's own track change isn't announced again", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    const out = await cmd(h, "next");
    // Past the coalescing delay, when a duplicate announcement would have been written.
    await Bun.sleep(80);
    expect(out).toBe("next\nPlaying: Undertow by Lumen Harbor.\nwv> ");
    expect(h.out.match(/Undertow/g)).toHaveLength(1);
  });

  test("Backspace and Ctrl-U edit the line; Ctrl-C cancels it, twice quits", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    h.mark();
    h.type("nexx\u007ft\r");
    await h.waitFor(/\nwv> $/);
    expect(h.since()).toBe("nexx\b \bt\nPlaying: Undertow by Lumen Harbor.\nwv> ");
    // Cursor keys are swallowed, not echoed.
    h.mark();
    h.type("\u001b[Apau\u001b[Dse\r");
    await h.waitFor(/\nwv> $/);
    expect(h.since()).toBe("pause\nPaused: Undertow by Lumen Harbor.\nwv> ");

    h.mark();
    h.type("play something");
    h.type("\u0003");
    await h.waitFor(/\nwv> $/);
    expect(h.since()).toBe("play something\nCanceled.\nwv> ");
    h.mark();
    h.type("\u0003");
    await h.waitFor(/\nwv> $/);
    expect(h.since()).toBe("\nPress Ctrl-C again to quit. The music keeps playing.\nwv> ");
    h.type("\u0003");
    expect(await h.done).toBe(Exit.ok);
    expect(h.d.calls.filter((c) => c.method === "library.search")).toHaveLength(0);
  });

  test("lyrics follow says the current line as it comes, until lyrics stop", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    const t = h.d.state.lib.tracks[h.d.state.queue[h.d.state.index]! - 1]!;
    const lines = lyricsFor(t).lines!;
    // Paused at 1:03: the line current then.
    const now = lines[currentLine(lines, h.d.state.positionMs)]!.text;
    expect(now).not.toBe("");
    h.mark();
    h.line("lyrics follow");
    await h.waitFor(`${now}\n`);
    expect(h.since()).toStartWith(
      "lyrics follow\nFollowing the lyrics, a line at a time. Type lyrics stop to stop.\nLyrics of Harbor Lights at 4AM by Lumen Harbor:\n",
    );
    expect(await cmd(h, "lyrics stop")).toBe("lyrics stop\nStopped following the lyrics.\nwv> ");
  });

  test("stop daemon shuts the daemon down and leaves", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    h.mark();
    h.line("stop daemon");
    expect(await h.done).toBe(Exit.ok);
    expect(h.since()).toBe("stop daemon\nStopped the daemon and the music.\n");
    expect(h.d.calls.at(-1)!.method).toBe("system.shutdown");
  });

  test("Ctrl-D on an empty line quits", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    h.type("\u0004");
    expect(await h.done).toBe(Exit.ok);
    expect(h.out).toEndWith(`${PROMPT}\nBye. The music keeps playing.\n`);
  });

  test("a lost daemon is said once; restart reconnects", async () => {
    const h = await start({ tty: true });
    await h.prompt();
    h.mark();
    h.d.close();
    await h.waitFor(/\nwv> $/);
    expect(h.since()).toBe(
      "\nLost the connection to the daemon. Type restart to start it again, or quit.\nwv> ",
    );
    expect(await cmd(h, "now")).toBe(
      "now\nNot connected to the daemon. Type restart to start it again, or quit.\nwv> ",
    );
    // With --no-daemon nothing can start it.
    expect(await cmd(h, "restart")).toContain("Couldn't start the daemon:");

    h.d = await startFakeDaemon({ socket: h.socket });
    const out = await cmd(h, "restart");
    expect(out).toContain("Connected to the daemon again.\nPaused: Harbor Lights at 4AM");
    // Notifications flow again on the new connection.
    h.mark();
    h.d.emit("toast", { level: "info", text: "back" });
    await h.waitFor("back\nwv> ");
    h.line("quit");
    expect(await h.done).toBe(Exit.ok);
  });
});
