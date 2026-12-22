import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  eventConnector,
  parseTopics,
  renderText,
  streamEvents,
  type TextMode,
} from "../../../src/cli/commands/events.ts";
import type { CliContext } from "../../../src/cli/context.ts";
import { CliError, Exit } from "../../../src/cli/exit.ts";
import { createOut } from "../../../src/cli/output.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { PlayerSnapshot } from "../../../src/ipc/protocol.ts";
import { type FakeState, startFakeDaemon } from "../../fakes/daemon.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wv-events-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fake(socket: string, seed?: (s: FakeState) => void) {
  const d = await startFakeDaemon({ socket, ...(seed ? { seed } : {}) });
  cleanup.push(() => d.close());
  return d;
}

function context(socket: string, noDaemon = false): { ctx: CliContext; notices: string[] } {
  const notices: string[] = [];
  const globals = {
    json: false,
    color: "never" as const,
    quiet: false,
    verbose: false,
    noDaemon,
    socket,
  };
  const out = createOut(globals, {
    stdout: { write: () => true },
    stderr: { write: (s: string) => notices.push(s) },
    env: {},
  });
  const ctx: CliContext = {
    globals,
    out,
    paths: resolvePaths({ env: { HOME: socket } }),
    env: {},
    config: async () => defaultConfig,
  };
  return { ctx, notices };
}

async function until(cond: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

interface Run {
  lines: string[];
  starts: number;
  /** Connection attempts. */
  opens: number;
  notices: string[];
  stop(): Promise<void>;
  done: Promise<void>;
}

/** Runs the stream against `socket` with an autostart that only counts (and fails like a daemon that won't start). */
function run(
  socket: string,
  opts: { topics?: string; text?: TextMode; noDaemon?: boolean; write?: (l: string) => void } = {},
): Run {
  const { ctx, notices } = context(socket, opts.noDaemon);
  const ac = new AbortController();
  const r: Run = {
    lines: [],
    starts: 0,
    opens: 0,
    notices,
    stop: async () => {
      ac.abort();
      await r.done;
    },
    done: Promise.resolve(),
  };
  const open = eventConnector(ctx, async () => {
    r.starts++;
    throw new CliError("the daemon didn't start", Exit.daemonUnavailable);
  });
  r.done = streamEvents({
    topics: parseTopics(opts.topics),
    text: opts.text ?? null,
    icons: "unicode",
    open: (first) => {
      r.opens++;
      return open(first);
    },
    write: opts.write ?? ((l) => r.lines.push(l)),
    notice: (t) => ctx.out.info(t),
    signal: ac.signal,
    retryMs: 20,
  });
  cleanup.push(() => ac.abort());
  return r;
}

const parsed = (line: string) => JSON.parse(line) as { v: number; topic: string; data: unknown };
const state = (line: string) => parsed(line).data as PlayerSnapshot;

describe("parseTopics", () => {
  test("short and full names, defaults, no repeats", () => {
    expect(parseTopics(undefined)).toEqual(["player.state", "track.changed"]);
    expect(parseTopics("player, queue.changed,queue,download,")).toEqual([
      "player.state",
      "queue.changed",
      "download.progress",
    ]);
  });

  test("unknown or empty topics are usage errors", () => {
    for (const spec of ["player,tracks", "player.stat", " , "]) {
      expect(() => parseTopics(spec)).toThrow(
        expect.objectContaining({ exit: Exit.usage }) as unknown as Error,
      );
    }
  });
});

describe("NDJSON stream", () => {
  test("starts with the current state, then prints only changes", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const d = await fake(socket);
    const r = run(socket);
    await until(() => r.lines.length === 1, "the initial line");
    expect(parsed(r.lines[0]!)).toMatchObject({ v: 1, topic: "player.state" });
    expect(state(r.lines[0]!)).toEqual(d.snapshot());
    await until(
      () => d.connections === 1 && d.calls.some((c) => c.method === "events.subscribe"),
      "subscribe",
    );

    // A burst of identical states (paused, and then playing with the clock moving on) is one line each.
    d.emitPlayer();
    d.emitPlayer();
    d.state.status = "playing";
    d.state.sampledAt = Date.now();
    d.emitPlayer();
    // The fake extrapolates a playing position from the real clock; let it move on.
    await Bun.sleep(30);
    d.emitPlayer();
    const track = d.snapshot().track;
    d.emit("track.changed", { track, index: 1 });
    d.emit("track.changed", { track, index: 1 });
    // A seek while playing is a change.
    d.state.positionMs = 5_000;
    d.state.sampledAt = Date.now();
    d.emitPlayer();
    await until(() => r.lines.length === 4, "the seek");
    expect(r.lines.map((l) => parsed(l).topic)).toEqual([
      "player.state",
      "player.state",
      "track.changed",
      "player.state",
    ]);
    expect(state(r.lines[1]!).status).toBe("playing");
    expect(state(r.lines[3]!).positionMs).toBeLessThan(6_000);
    await r.stop();
    expect(r.starts).toBe(0);
  });

  test("only the requested topics", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const d = await fake(socket);
    const r = run(socket, { topics: "toast" });
    await until(() => r.lines.length === 1, "the initial line");
    await until(() => d.calls.some((c) => c.method === "events.subscribe"), "subscribe");
    d.state.status = "playing";
    d.emitPlayer();
    d.emit("toast", { level: "info", text: "hello" });
    await until(() => r.lines.length === 2, "the toast");
    expect(parsed(r.lines[1]!)).toEqual({
      v: 1,
      topic: "toast",
      data: { level: "info", text: "hello" },
    });
    await r.stop();
  });

  test("reconnects after a daemon restart without starting one", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const first = await fake(socket);
    const r = run(socket);
    await until(() => r.lines.length === 1, "the initial line");
    first.close();
    await until(() => r.lines.length === 2, "the stopped line");
    expect(state(r.lines[1]!)).toMatchObject({ status: "stopped", track: null, index: -1 });
    expect(r.notices.join("")).toContain("went away");
    // The stream keeps polling quietly: no repeated stopped lines while the daemon is down.
    const polls = r.opens;
    await until(() => r.opens >= polls + 3, "a few polls");
    expect(r.lines).toHaveLength(2);

    const second = await fake(socket, (s) => {
      s.status = "playing";
      s.sampledAt = Date.now();
    });
    await until(() => r.lines.length === 3, "the state after reconnecting");
    expect(state(r.lines[2]!)).toMatchObject({ status: "playing", track: second.snapshot().track });
    await r.stop();
    expect(r.starts).toBe(0);
  });

  test("the first attempt may start the daemon, later ones never; --no-daemon never", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const r = run(socket);
    await until(() => r.lines.length === 1, "the stopped line");
    expect(state(r.lines[0]!).status).toBe("stopped");
    await until(() => r.opens >= 3, "a few polls");
    expect(r.starts).toBe(1);
    expect(r.lines).toHaveLength(1);
    await fake(socket);
    await until(() => r.lines.length === 2, "the state once the daemon is up");
    expect(state(r.lines[1]!).status).toBe("paused");
    expect(r.starts).toBe(1);
    await r.stop();

    const quiet = run(join(tempDir(), "none.sock"), { noDaemon: true });
    await until(() => quiet.lines.length === 1, "the stopped line");
    await until(() => quiet.opens >= 3, "a few polls");
    await quiet.stop();
    expect(quiet.starts).toBe(0);
  });

  test("a failing write ends the stream with that error", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const d = await fake(socket);
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    let writes = 0;
    const r = run(socket, {
      write: () => {
        if (++writes > 1) throw epipe;
      },
    });
    await until(() => writes === 1, "the initial line");
    await until(() => d.calls.some((c) => c.method === "events.subscribe"), "subscribe");
    d.state.status = "playing";
    d.emitPlayer();
    expect(
      await r.done.then(
        () => null,
        (e: unknown) => e,
      ),
    ).toBe(epipe);
  });
});

describe("text stream", () => {
  const mode: TextMode = { format: "{status}: {artist} — {title}", waybar: null };

  test("a line per visible change; nothing playing is an empty line", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const d = await fake(socket);
    const r = run(socket, { text: mode });
    const t = d.snapshot().track!;
    await until(() => r.lines.length === 1, "the initial line");
    expect(r.lines[0]).toBe(`paused: ${t.artists[0]} — ${t.title}`);
    await until(() => d.calls.some((c) => c.method === "events.subscribe"), "subscribe");
    d.emitPlayer();
    d.emit("queue.changed", { length: d.state.queue.length, index: d.state.index });
    d.state.status = "playing";
    d.emitPlayer();
    await until(() => r.lines.length === 2, "playing");
    expect(r.lines[1]).toBe(`playing: ${t.artists[0]} — ${t.title}`);
    d.close();
    await until(() => r.lines.length === 3, "the empty line");
    expect(r.lines[2]).toBe("");
    await r.stop();
  });

  test("Waybar JSON is markup-escaped and carries the state as class", () => {
    const s = {
      status: "playing",
      track: {
        id: 1,
        title: "Salt & <Light>",
        artists: ["A & B"],
        album: "Album",
        year: null,
        durationMs: 1000,
        source: "local",
        path: null,
        services: [],
        local: true,
        liked: [],
        confidence: null,
      },
      positionMs: 0,
      durationMs: 1000,
      volume: 50,
      muted: false,
      shuffle: false,
      repeat: "off",
      index: 0,
      queueLength: 1,
      engine: "mpv",
      sampledAt: 0,
      stream: null,
    } satisfies PlayerSnapshot;
    const waybar: TextMode = { format: "{artist} — {title}", waybar: { tooltip: "{album}" } };
    expect(JSON.parse(renderText(waybar, s, "unicode", true))).toEqual({
      text: "A &amp; B — Salt &amp; &lt;Light&gt;",
      tooltip: "Album",
      class: "playing",
      alt: "playing",
    });
    expect(JSON.parse(renderText(waybar, { ...s, track: null }, "unicode", false))).toEqual({
      text: "",
      tooltip: "",
      class: "offline",
      alt: "offline",
    });
  });
});

describe("process", () => {
  const ROOT = join(import.meta.dir, "../../..");
  /** `wv events` as its own process (Main registers the command in the CLI; this runs it the same way). */
  function spawnEvents(socket: string) {
    const script = `
      import { runCommand } from "citty";
      import { events } from "${ROOT}/src/cli/commands/events.ts";
      import { createOut } from "${ROOT}/src/cli/output.ts";
      import { defaultConfig } from "${ROOT}/src/core/config/load.ts";
      import { resolvePaths } from "${ROOT}/src/core/paths.ts";
      const globals = { json: false, color: "never", quiet: false, verbose: false, noDaemon: true, socket: ${JSON.stringify(socket)} };
      const ctx = { globals, out: createOut(globals), paths: resolvePaths(), env: {}, config: async () => defaultConfig };
      await runCommand(events(ctx), { rawArgs: [] });
      process.exitCode = 0;
    `;
    return Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      cwd: ROOT,
    });
  }

  async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    let buf = "";
    while (!buf.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
    }
    reader.releaseLock();
    return buf.split("\n")[0]!;
  }

  async function exitWithin(p: Bun.Subprocess, ms: number): Promise<number | null> {
    return Promise.race([p.exited, Bun.sleep(ms).then(() => null)]);
  }

  test("exits quietly when the reader goes away (EPIPE)", async () => {
    const socket = join(tempDir(), "wvd.sock");
    const d = await fake(socket);
    const p = spawnEvents(socket);
    cleanup.push(() => p.kill());
    expect(parsed(await firstLine(p.stdout)).topic).toBe("player.state");
    await p.stdout.cancel();
    // A real pipe: the write after the reader left is what fails, so keep changing the state until the process ends.
    for (let i = 0; i < 20 && p.exitCode === null; i++) {
      d.state.volume = i;
      d.emitPlayer();
      await Bun.sleep(25);
    }
    expect(await exitWithin(p, 3000)).toBe(0);
    expect(await new Response(p.stderr).text()).toBe("");
  });

  test("exits quietly on SIGTERM", async () => {
    const socket = join(tempDir(), "wvd.sock");
    await fake(socket);
    const p = spawnEvents(socket);
    cleanup.push(() => p.kill());
    expect(parsed(await firstLine(p.stdout)).topic).toBe("player.state");
    p.kill("SIGTERM");
    expect(await exitWithin(p, 3000)).toBe(0);
  });
});
