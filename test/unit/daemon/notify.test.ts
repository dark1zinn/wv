import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { Config } from "../../../src/core/config/schema.ts";
import type { Logger } from "../../../src/core/log.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { PlaybackHub } from "../../../src/daemon/integrations/hub.ts";
import {
  appleScriptString,
  NotifyService,
  type NotifySpawn,
} from "../../../src/daemon/integrations/notify.ts";
import { openDb } from "../../../src/db/index.ts";
import type { PlayerSnapshot, PlayerStatus, TrackInfo } from "../../../src/ipc/protocol.ts";

function track(id: number, over: Partial<TrackInfo> = {}): TrackInfo {
  return {
    id,
    title: `Title ${id}`,
    artists: ["Artist"],
    album: "Album",
    year: null,
    durationMs: 200_000,
    source: "local",
    path: null,
    services: [],
    local: true,
    liked: [],
    confidence: null,
    ...over,
  };
}

let snap: PlayerSnapshot;
let hub: PlaybackHub;
let calls: string[][];
let spawnImpl: NotifySpawn;
let logs: string[];
let config: Config["integrations"];
let art: (id: number) => Promise<string | null>;
let svc: NotifyService;

const log: Logger = {
  debug: () => {},
  info: (m) => logs.push(m),
  warn: (m) => logs.push(m),
  error: (m) => logs.push(m),
  child: () => log,
};

function emit(t: TrackInfo | null, status: PlayerStatus, positionMs = 0): void {
  snap = { ...snap, track: t, status, positionMs, sampledAt: Date.now() };
  hub.notify("player.state", snap);
}

/** Let the notification chain (art race, spawns) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await settle();
}

/** The notify-send calls that showed something. */
function shown(): string[][] {
  return calls.filter((c) => c[1] !== "--version");
}

/** Summary and body: what follows `--`. */
function text(argv: string[]): string[] {
  return argv.slice(argv.indexOf("--") + 1);
}

function service(platform: NodeJS.Platform = "linux"): NotifyService {
  svc = new NotifyService({
    hub,
    config,
    log,
    art: (id) => art(id),
    platform,
    spawn: (argv) => {
      calls.push(argv);
      return spawnImpl(argv);
    },
  });
  svc.start();
  return svc;
}

beforeEach(() => {
  jest.useFakeTimers();
  snap = {
    status: "stopped",
    track: null,
    positionMs: 0,
    durationMs: null,
    volume: 100,
    muted: false,
    shuffle: false,
    repeat: "off",
    index: -1,
    queueLength: 0,
    engine: "mpv",
    sampledAt: 0,
    stream: null,
  };
  hub = new PlaybackHub({
    db: openDb(":memory:", { log: nullLogger }),
    log: nullLogger,
    snapshot: () => snap,
  });
  calls = [];
  logs = [];
  config = { mpris: true, notifications: "track-change", listenbrainz_token: "" };
  art = async () => null;
  let id = 40;
  spawnImpl = async (argv) =>
    argv[1] === "--version"
      ? { code: 0, stdout: "notify-send 0.8.3\n" }
      : { code: 0, stdout: `${++id}\n` };
});

afterEach(async () => {
  await svc.close();
  jest.useRealTimers();
});

describe("NotifyService", () => {
  test("rapid skips: only the track still playing after 1 s, replacing the previous notification", async () => {
    service();
    emit(track(1), "playing");
    await advance(300);
    emit(track(2), "stopped");
    emit(track(2), "playing");
    await advance(300);
    emit(track(3), "playing");
    await advance(999);
    expect(shown()).toEqual([]);
    await advance(1);
    expect(shown().map((c) => text(c)[0])).toEqual(["Title 3"]);
    const first = shown()[0]!;
    expect(first).toContain("--app-name=wv");
    expect(first).toContain("--urgency=low");
    expect(first).toContain("--print-id");
    expect(first.some((a) => a.startsWith("--replace-id"))).toBe(false);

    emit(track(4), "playing");
    await advance(1000);
    expect(shown()[1]).toContain("--replace-id=41");
  });

  test("no notification for a restored paused track, pause/resume, repeats and jumps", async () => {
    // A restored session: the first state the service sees is a paused track.
    emit(track(1), "paused", 50_000);
    service();
    emit(track(1), "playing", 50_000);
    await advance(2000);
    expect(shown()).toEqual([]);

    // While a track loads the player reports it as paused.
    emit(track(3), "paused");
    await advance(2000);
    expect(shown()).toEqual([]);
    emit(track(3), "playing");
    await advance(1000);
    expect(shown()).toHaveLength(1);
    emit(track(3), "paused", 1000);
    emit(track(3), "playing", 1000);
    // Repeat one: the same track starting over.
    emit(track(3), "playing", 150_000);
    emit(track(3), "playing", 0);
    emit(track(3), "stopped", 0);
    emit(track(3), "playing", 0);
    await advance(2000);
    expect(shown()).toHaveLength(1);
  });

  test("escapes markup in the body and passes titles after --", async () => {
    service();
    emit(
      track(1, { title: "-rf <b>x</b>", artists: ["Tom & Jerry"], album: "<i>A</i>" }),
      "playing",
    );
    await advance(1000);
    expect(text(shown()[0]!)).toEqual(["-rf <b>x</b>", "Tom &amp; Jerry · &lt;i&gt;A&lt;/i&gt;"]);
  });

  test("uses the cover when it arrives within 300 ms, and goes without it otherwise", async () => {
    service();
    art = async (id) => (id === 1 ? "/cache/art/1.jpg" : new Promise(() => {}));
    emit(track(1), "playing");
    await advance(1000);
    expect(shown()[0]).toContain("--icon=/cache/art/1.jpg");
    emit(track(2), "playing");
    await advance(1000);
    expect(shown()).toHaveLength(1);
    await advance(300);
    expect(shown()).toHaveLength(2);
    expect(shown()[1]!.some((a) => a.startsWith("--icon"))).toBe(false);
  });

  test("an old notify-send replaces through the synchronous hint", async () => {
    spawnImpl = async (argv) =>
      argv[1] === "--version"
        ? { code: 0, stdout: "notify-send 0.7.7\n" }
        : { code: 0, stdout: "" };
    service();
    emit(track(1), "playing");
    await advance(1000);
    const argv = shown()[0]!;
    expect(argv).toContain("--hint=string:x-canonical-private-synchronous:wv");
    expect(argv).not.toContain("--print-id");
  });

  test("errors mode: error toasts only; off: nothing", async () => {
    config.notifications = "errors";
    service();
    emit(track(1), "playing");
    await advance(1000);
    hub.notify("toast", { level: "warn", text: "slow" });
    hub.notify("toast", { level: "error", text: "mpv <crashed>" });
    hub.notify("toast", { level: "error", text: "mpv <crashed>" });
    await advance(0);
    expect(shown().map(text)).toEqual([["wv", "mpv &lt;crashed&gt;"]]);
    expect(shown()[0]).toContain("--urgency=normal");

    config.notifications = "off";
    svc.configChanged("integrations.notifications");
    hub.notify("toast", { level: "error", text: "other" });
    emit(track(2), "playing");
    await advance(1000);
    expect(shown()).toHaveLength(1);
  });

  test("missing notify-send: logged once, then quiet", async () => {
    spawnImpl = async () => {
      throw Object.assign(new Error("Executable not found in $PATH"), { code: "ENOENT" });
    };
    service();
    for (let id = 1; id <= 3; id++) {
      emit(track(id), "playing");
      await advance(1000);
    }
    hub.notify("toast", { level: "error", text: "boom" });
    await advance(0);
    expect(calls).toHaveLength(1);
    expect(logs).toEqual(["notify-send not available: no desktop notifications"]);
  });

  test("a failing notify-send logs once per state change", async () => {
    let code = 1;
    spawnImpl = async (argv) => ({ code: argv[1] === "--version" ? 0 : code, stdout: "" });
    service();
    for (let id = 1; id <= 3; id++) {
      emit(track(id), "playing");
      await advance(1000);
    }
    expect(logs).toEqual(["notify-send failed"]);
    code = 0;
    emit(track(4), "playing");
    await advance(1000);
    expect(logs).toEqual(["notify-send failed", "notify-send works again"]);
  });

  test("macOS: osascript with AppleScript string escaping", async () => {
    service("darwin");
    emit(track(1, { title: 'Say "hi" \\ bye', artists: ["A"], album: null }), "playing");
    await advance(1000);
    expect(calls).toEqual([
      ["osascript", "-e", 'display notification "A" with title "Say \\"hi\\" \\\\ bye"'],
    ]);
    expect(appleScriptString("a\nb")).toBe('"a b"');
  });
});
