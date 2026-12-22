import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "citty";
import {
  currentLine,
  type FollowClock,
  LyricsFollower,
  lyrics,
  lyricsText,
} from "../../../src/cli/commands/lyrics.ts";
import type { CliContext } from "../../../src/cli/context.ts";
import { CliError, Exit } from "../../../src/cli/exit.ts";
import { createOut } from "../../../src/cli/output.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { LyricsView, PlayerSnapshot, TrackInfo } from "../../../src/ipc/protocol.ts";
import { type FakeState, startFakeDaemon } from "../../fakes/daemon.ts";
import { lyricsFor } from "../../fixtures/tui/library.ts";

/** A clock that only moves when told; due timers fire in time order. */
function fakeClock() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: FollowClock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h) => void timers.delete(h as number),
  };
  return {
    clock,
    get now() {
      return now;
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const e of timers) if (e[1].at <= end && (!due || e[1].at < due[1].at)) due = e;
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function track(id: number): TrackInfo {
  return {
    id,
    title: `Song ${id}`,
    artists: ["Band"],
    album: null,
    year: null,
    durationMs: 60_000,
    source: "local",
    path: null,
    services: [],
    local: true,
    liked: [],
    confidence: null,
  };
}

function view(trackId: number, over: Partial<LyricsView> = {}): LyricsView {
  return {
    trackId,
    lines: null,
    plain: null,
    instrumental: false,
    source: "lrclib",
    offsetMs: 0,
    ...over,
  };
}

const LYRICS: Record<number, LyricsView> = {
  1: view(1, {
    lines: [
      { atMs: 1000, text: "one" },
      { atMs: 3000, text: "two" },
      { atMs: 6000, text: "three" },
    ],
  }),
  2: view(2, { lines: [{ atMs: 2000, text: "late" }], offsetMs: 500 }),
  3: view(3, { plain: "words without timing", source: "ytmusic" }),
  4: view(4, { instrumental: true }),
};

function setup() {
  const c = fakeClock();
  const out: string[] = [];
  const asked: number[] = [];
  const f = new LyricsFollower({
    print: (l) => out.push(l),
    header: (t) => `# ${t.title}`,
    lyrics: async (id) => {
      asked.push(id);
      return LYRICS[id] ?? view(id, { source: null });
    },
    clock: c.clock,
  });
  const snap = (
    id: number | null,
    status: PlayerSnapshot["status"],
    positionMs: number,
  ): PlayerSnapshot => ({
    status,
    track: id === null ? null : track(id),
    positionMs,
    durationMs: 60_000,
    volume: 50,
    muted: false,
    shuffle: false,
    repeat: "off",
    index: 0,
    queueLength: 1,
    engine: "mpv",
    sampledAt: c.now,
    stream: null,
  });
  return { c, out, asked, f, snap };
}

describe("LyricsFollower", () => {
  test("prints lines as they become current, across pause, resume and seeks", async () => {
    const { c, out, f, snap } = setup();
    f.state(snap(1, "playing", 0));
    await flush();
    expect(out).toEqual(["# Song 1"]);
    c.advance(999);
    expect(out).toHaveLength(1);
    c.advance(1);
    expect(out).toEqual(["# Song 1", "one"]);
    c.advance(2000);
    expect(out.at(-1)).toBe("two");

    // Paused at 3.5 s: time passes, nothing prints, no timer waits.
    c.advance(500);
    f.state(snap(1, "paused", 3500));
    c.advance(10_000);
    expect(out).toHaveLength(3);
    expect(c.pending()).toBe(0);

    // Resumed: "two" is still current; "three" comes 2.5 s later.
    f.state(snap(1, "playing", 3500));
    expect(out).toHaveLength(3);
    c.advance(2499);
    expect(out).toHaveLength(3);
    c.advance(1);
    expect(out.at(-1)).toBe("three");

    // Seek back: the line that is current again prints again, then playback carries on from there.
    f.state(snap(1, "playing", 1500));
    expect(out.at(-1)).toBe("one");
    c.advance(1500);
    expect(out.at(-1)).toBe("two");
    // Seek far forward: only the current line, not the ones skipped.
    f.position({ positionMs: 7000, durationMs: 60_000, sampledAt: c.now });
    expect(out.slice(-2)).toEqual(["two", "three"]);
    // Before the first line: nothing current; line one prints again when reached.
    f.state(snap(1, "playing", 0));
    c.advance(1000);
    expect(out.slice(-2)).toEqual(["three", "one"]);
  });

  test("a track change prints a header, applies the new offset and drops the old timers", async () => {
    const { c, out, f, snap } = setup();
    f.state(snap(1, "playing", 0));
    await flush();
    c.advance(1000);
    f.state(snap(2, "playing", 1000));
    await flush();
    expect(out).toEqual(["# Song 1", "one", "# Song 2"]);
    // offsetMs 500: the line at 2.0 s shows at position 1.5 s.
    c.advance(499);
    expect(out).toHaveLength(3);
    c.advance(1);
    expect(out.at(-1)).toBe("late");
    c.advance(30_000);
    expect(out).toHaveLength(4);
    expect(c.pending()).toBe(0);
  });

  test("plain-only, instrumental and missing lyrics are said once per track", async () => {
    const { out, f, snap, asked } = setup();
    f.state(snap(3, "playing", 0));
    await flush();
    f.state(snap(3, "paused", 4000));
    f.state(snap(4, "playing", 0));
    await flush();
    f.state(snap(5, "playing", 0));
    await flush();
    f.state(snap(5, "playing", 100));
    expect(out).toEqual([
      "# Song 3",
      "(no synced lyrics for this track; wv lyrics prints the plain text)",
      "# Song 4",
      "(instrumental)",
      "# Song 5",
      "(no lyrics found)",
    ]);
    expect(asked).toEqual([3, 4, 5]);
  });

  test("lyrics arriving after the track changed are dropped; stopping and replaying starts over", async () => {
    const { c, out, f, snap } = setup();
    f.state(snap(1, "playing", 0));
    f.state(snap(2, "playing", 0));
    await flush();
    c.advance(10_000);
    expect(out).toEqual(["# Song 1", "# Song 2", "late"]);
    f.state(snap(null, "stopped", 0));
    f.state(snap(2, "playing", 1600));
    await flush();
    expect(out.slice(3)).toEqual(["# Song 2", "late"]);
    f.close();
    expect(c.pending()).toBe(0);
  });
});

test("currentLine and lyricsText", () => {
  const lines = LYRICS[1]!.lines!;
  expect([0, 999, 1000, 2999, 3000, 99_999].map((ms) => currentLine(lines, ms))).toEqual([
    -1, -1, 0, 0, 1, 2,
  ]);
  expect(lyricsText(LYRICS[1]!)).toBe("one\ntwo\nthree");
  expect(lyricsText(LYRICS[3]!)).toBe("words without timing");
  expect(lyricsText(LYRICS[4]!)).toBeNull();
});

describe("wv lyrics", () => {
  async function runLyrics(seed?: (s: FakeState) => void) {
    const dir = mkdtempSync(join(tmpdir(), "wv-lyrics-"));
    const d = await startFakeDaemon({ socket: join(dir, "wvd.sock"), ...(seed ? { seed } : {}) });
    const printed: string[] = [];
    const globals = {
      json: false,
      color: "never" as const,
      quiet: false,
      verbose: false,
      noDaemon: true,
      socket: d.socket,
    };
    const ctx: CliContext = {
      globals,
      out: createOut(globals, {
        stdout: { write: (s: string) => printed.push(s) },
        stderr: { write: () => true },
        env: {},
      }),
      paths: resolvePaths({ env: { HOME: dir } }),
      env: {},
      config: async () => defaultConfig,
    };
    try {
      const error = await runCommand(lyrics(ctx), { rawArgs: [] }).then(
        () => null,
        (e: unknown) => e,
      );
      return { printed: printed.join(""), error, d };
    } finally {
      d.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("prints the current track's synced lines as text", async () => {
    const { printed, error, d } = await runLyrics();
    expect(error).toBeNull();
    const id = d.state.queue[d.state.index]!;
    const expected = lyricsFor(d.state.lib.tracks[id - 1]!).lines!.map((l) => l.text);
    expect(printed).toBe(`${expected.join("\n")}\n`);
  });

  test("nothing playing is exit 3", async () => {
    const { printed, error } = await runLyrics((s) => {
      s.index = -1;
      s.status = "stopped";
    });
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).exit).toBe(Exit.notFound);
    expect(printed).toBe("");
  });
});
