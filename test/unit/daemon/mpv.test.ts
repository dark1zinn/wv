import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { MpvEngine, buildMpvArgs, type MpvEngineOptions } from "../../../src/daemon/engine/mpv.ts";
import type { EngineEvent } from "../../../src/daemon/engine/types.ts";
import type { Playable } from "../../../src/providers/types.ts";
import { FakeMpv, NO_REPLY, commandName, type FakeCommand } from "../../fakes/mpv.ts";

const base = {
  socketPath: "/run/wv/mpv.sock",
  normalize: "off",
  gapless: true,
  eq: { preset: "flat", custom: [] },
} satisfies Pick<MpvEngineOptions, "socketPath" | "normalize" | "gapless" | "eq">;

describe("buildMpvArgs", () => {
  test("base flags, no filters when flat and off", () => {
    const args = buildMpvArgs(base);
    expect(args).toContain("--idle=yes");
    expect(args).toContain("--input-ipc-server=/run/wv/mpv.sock");
    expect(args).toContain("--gapless-audio=yes");
    expect(args).toContain("--no-config");
    expect(args).toContain("--ytdl=no");
    expect(args.some((a) => a.startsWith("--af") || a.startsWith("--replaygain"))).toBe(false);
    expect(buildMpvArgs({ ...base, gapless: false })).toContain("--gapless-audio=no");
  });

  test("replaygain", () => {
    expect(buildMpvArgs({ ...base, normalize: "replaygain" })).toContain("--replaygain=track");
  });

  test("loudnorm and an EQ preset share one --af chain", () => {
    const af = buildMpvArgs({
      ...base,
      normalize: "loudnorm",
      eq: { preset: "bass", custom: [] },
    }).filter((a) => a.startsWith("--af"));
    expect(af).toEqual([
      "--af=loudnorm=I=-14,equalizer=f=31:t=o:w=1:g=6,equalizer=f=62:t=o:w=1:g=5," +
        "equalizer=f=125:t=o:w=1:g=4,equalizer=f=250:t=o:w=1:g=2",
    ]);
  });

  test("custom EQ only emits non-zero bands", () => {
    const args = buildMpvArgs({
      ...base,
      eq: { preset: "custom", custom: [0, 0, 0, 0, 0, 0, 0, 0, 0, -3.5] },
    });
    expect(args).toContain("--af=equalizer=f=16000:t=o:w=1:g=-3.5");
  });
});

const A: Playable = { kind: "file", path: "/music/a.flac" };
const B: Playable = { kind: "file", path: "/music/b.flac" };

describe("MpvEngine (fake mpv)", () => {
  let dir: string;
  let fake: FakeMpv;
  let engine: MpvEngine;
  let events: EngineEvent[];
  let spawn: NonNullable<MpvEngineOptions["spawn"]>;
  const ofType = <T extends EngineEvent["type"]>(type: T) =>
    events.filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);
  const names = () => fake.commands.map(commandName);
  const lastId = () => fake.playlist.at(-1)?.id ?? -1;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-mpv-"));
    fake = new FakeMpv();
    spawn = fake.spawn;
    engine = new MpvEngine({
      ...base,
      socketPath: join(dir, "mpv.sock"),
      mpvPath: "/usr/bin/mpv",
      log: nullLogger,
      spawn: (argv) => spawn(argv),
      backoff: { minMs: 10, maxMs: 40 },
    });
    events = [];
    engine.on((e) => events.push(e));
  });

  afterEach(async () => {
    await engine.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("start removes a stale socket, spawns mpv and observes properties", async () => {
    writeFileSync(join(dir, "mpv.sock"), "stale");
    await engine.start();
    expect(fake.spawns).toHaveLength(1);
    expect(fake.spawns[0]?.[0]).toBe("/usr/bin/mpv");
    expect(fake.spawns[0]).toContain(`--input-ipc-server=${join(dir, "mpv.sock")}`);
    const observed = fake.named("observe_property").map((c) => (Array.isArray(c) ? c[2] : null));
    expect(observed.sort()).toEqual([
      "duration",
      "idle-active",
      "mute",
      "pause",
      "time-pos",
      "volume",
    ]);
    expect(engine.state()).toEqual({
      idle: true,
      paused: false,
      positionMs: 0,
      durationMs: null,
      volume: 100,
      muted: false,
    });
  });

  test("load → started, with start offset and pause cleared after load", async () => {
    await engine.start();
    await engine.load(A, { startMs: 12_500 });
    const load = fake.named("loadfile")[0];
    expect(load).toEqual({
      name: "loadfile",
      url: A.path,
      flags: "replace",
      options: { start: "12.500" },
    });
    const tail = fake.commands.slice(fake.commands.indexOf(load as FakeCommand));
    expect(tail.map(commandName)).toEqual(["loadfile", "set_property"]);
    expect(tail[1]).toEqual(["set_property", "pause", false]);

    fake.startFile(lastId());
    await fake.until(() => ofType("started").length === 1);
    expect(ofType("started")[0]).toEqual({ type: "started", item: A, gapless: false });
  });

  test("start-file/end-file arriving before the loadfile reply are not lost", async () => {
    await engine.start();
    let next = 1;
    fake.reply = (c) => {
      if (commandName(c) !== "loadfile") return undefined;
      const id = next++;
      fake.startFile(id);
      if (id === 2) fake.endFile(id, "error", "loading failed");
      return { playlist_entry_id: id };
    };
    await engine.load(A);
    await engine.load(B);
    await fake.until(() => ofType("failed").length === 1);
    expect(ofType("started")).toEqual([{ type: "started", item: A, gapless: false }]);
    expect(ofType("failed")).toEqual([{ type: "failed", item: B, error: "loading failed" }]);
  });

  test("paused load sets pause before loadfile and never unpauses", async () => {
    await engine.start();
    await engine.load(A, { paused: true });
    const i = names().indexOf("loadfile");
    expect(fake.commands[i - 1]).toEqual(["set_property", "pause", true]);
    expect(fake.commands.slice(i + 1)).toEqual([]);
  });

  test("url headers go into per-file options: user-agent, then http-header-fields with commas escaped", async () => {
    await engine.start();
    await engine.load({
      kind: "url",
      url: "https://x/a",
      headers: { "User-Agent": "Mozilla/5.0 (X, Y)", Cookie: "a=1,b=2", "X-Y": "z" },
    });
    expect(fake.named("loadfile")[0]).toEqual({
      name: "loadfile",
      url: "https://x/a",
      flags: "replace",
      options: {
        "user-agent": "Mozilla/5.0 (X, Y)",
        "http-header-fields": "Cookie: a=1\\,b=2,X-Y: z",
      },
    });
  });

  test("preload → EOF → gapless started; replacing a preload removes the old entry", async () => {
    await engine.start();
    await engine.load(A);
    const a = lastId();
    fake.startFile(a);
    await engine.preload({ kind: "file", path: "/music/old.flac" });
    await engine.preload(B);
    expect(fake.named("playlist-remove")).toEqual([["playlist-remove", 1]]);
    expect(fake.playlist.map((e) => e.filename)).toEqual([A.path, B.path]);
    const b = lastId();

    fake.endFile(a, "eof");
    fake.startFile(b);
    await fake.until(() => ofType("started").length === 2);
    expect(ofType("started")[1]).toEqual({ type: "started", item: B, gapless: true });
    expect(names()).toContain("playlist-clear");
    expect(ofType("ended")).toEqual([]);
  });

  test("clearPreload removes the appended entry", async () => {
    await engine.start();
    await engine.load(A);
    await engine.preload(B);
    await engine.clearPreload();
    expect(fake.playlist.map((e) => e.filename)).toEqual([A.path]);
  });

  test("error → failed, then mpv advances to the preload", async () => {
    await engine.start();
    await engine.load(A);
    const a = lastId();
    await engine.preload(B);
    const b = lastId();
    fake.emit({ event: "start-file", playlist_entry_id: a });
    fake.endFile(a, "error", "loading failed");
    fake.startFile(b);
    await fake.until(() => ofType("started").length === 1);
    expect(ofType("failed")).toEqual([{ type: "failed", item: A, error: "loading failed" }]);
    expect(ofType("started")[0]).toEqual({ type: "started", item: B, gapless: true });
  });

  test("EOF with nothing queued → ended once idle; own stops are silent", async () => {
    await engine.start();
    fake.setProperty("idle-active", false);
    await engine.load(A);
    const first = lastId();
    fake.startFile(first);
    await engine.load(B);
    fake.endFile(first, "stop");
    const b = lastId();
    fake.startFile(b);
    fake.endFile(b, "eof");
    fake.setProperty("idle-active", true);
    await fake.until(() => ofType("ended").length === 1);
    const tail = events.slice(-2);
    expect(tail[0]).toMatchObject({ type: "state", state: { idle: true } });
    expect(tail[1]).toEqual({ type: "ended" });
  });

  test("state snapshots on property changes", async () => {
    await engine.start();
    fake.setProperty("volume", 40);
    fake.setProperty("mute", true);
    fake.setProperty("duration", 180.25);
    fake.setProperty("volume", 40);
    fake.setProperty("pause", true);
    await fake.until(() => engine.state().paused);
    expect(ofType("state")).toHaveLength(4);
    expect(engine.state()).toMatchObject({ volume: 40, muted: true, durationMs: 180_250 });
  });

  test("play, pause and load settle the paused state before mpv reports the change", async () => {
    // The fake acknowledges set_property and never sends the property-change by itself.
    await engine.start();
    await engine.pause();
    expect(engine.state().paused).toBe(true);
    await engine.play();
    expect(engine.state().paused).toBe(false);
    await engine.pause();
    await engine.load({ kind: "file", path: "/a.flac" });
    expect(engine.state().paused).toBe(false);
    expect(ofType("state").map((e) => e.state.paused)).toEqual([true, false, true, false]);
    // The late report repeats what is known: no second event.
    fake.setProperty("pause", false);
    fake.setProperty("volume", 33);
    await fake.until(() => engine.state().volume === 33);
    expect(ofType("state")).toHaveLength(5);
  });

  test("position is throttled to 4 Hz, seek reports immediately", async () => {
    await engine.start();
    for (let i = 1; i <= 10; i++) fake.setProperty("time-pos", i / 100);
    await fake.until(() => engine.state().positionMs === 100);
    expect(ofType("position")).toEqual([{ type: "position", positionMs: 10 }]);
    await fake.until(() => ofType("position").length === 2, 500);
    expect(ofType("position")[1]).toEqual({ type: "position", positionMs: 100 });

    await engine.seek(30_000);
    expect(fake.named("seek")).toEqual([["seek", 30, "absolute"]]);
    expect(ofType("position").at(-1)).toEqual({ type: "position", positionMs: 30_000 });
  });

  test("a new file never reports the previous file's position", async () => {
    await engine.start();
    await engine.load({ kind: "file", path: "/a.flac" });
    fake.startFile(lastId());
    fake.setProperty("time-pos", 90);
    await fake.until(() => engine.state().positionMs === 90_000);
    await engine.pause();
    events.length = 0;
    // The old file still reports while mpv switches.
    await engine.load({ kind: "file", path: "/b.flac" }, { startMs: 5_000 });
    fake.setProperty("time-pos", 90.2);
    fake.setProperty("duration", 60);
    await fake.until(() => engine.state().durationMs === 60_000);
    expect(ofType("state").map((e) => e.state.positionMs)).toEqual([5_000, 5_000]);
    expect(ofType("position").every((e) => e.positionMs === 5_000)).toBe(true);
    fake.startFile(lastId());
    fake.setProperty("time-pos", 5.1);
    await fake.until(() => engine.state().positionMs === 5_100);
    // mpv moving on to the preload by itself starts from 0 too.
    await engine.preload({ kind: "file", path: "/c.flac" });
    fake.startFile(lastId());
    await fake.until(() => ofType("started").some((e) => e.gapless));
    expect(engine.state().positionMs).toBe(0);
  });

  test("crash → respawn → reload at last position, paused, preload re-appended → recovered", async () => {
    await engine.start();
    await engine.load(A);
    fake.startFile(lastId());
    await engine.preload(B);
    fake.setProperty("volume", 55);
    fake.setProperty("pause", true);
    fake.setProperty("time-pos", 42.5);
    await fake.until(() => engine.state().positionMs === 42_500 && engine.state().paused);

    fake.reply = (c) => (commandName(c) === "set_property" ? NO_REPLY : undefined);
    const sets = fake.named("set_property").length;
    const hanging = engine.play();
    await fake.until(() => fake.named("set_property").length > sets);
    fake.reply = null;
    const before = fake.commands.length;
    fake.crash();
    await expect(hanging).rejects.toThrow("disconnected");

    await fake.until(() => ofType("recovered").length === 1);
    expect(ofType("crashed")).toHaveLength(1);
    expect(fake.spawns).toHaveLength(2);
    expect(fake.spawns[1]).toContain("--pause=yes");
    expect(fake.spawns[1]).toContain("--volume=55");
    const after = fake.commands.slice(before).filter((c) => commandName(c) === "loadfile");
    expect(after).toEqual([
      { name: "loadfile", url: A.path, flags: "replace", options: { start: "42.500" } },
      { name: "loadfile", url: B.path, flags: "append" },
    ]);
    expect(engine.state()).toMatchObject({ positionMs: 42_500, paused: true, volume: 55 });

    // The reloaded item is not announced as a new start; the re-appended preload still works.
    const [reloaded, preload] = fake.playlist;
    fake.startFile(reloaded?.id ?? -1);
    fake.endFile(reloaded?.id ?? -1, "eof");
    fake.startFile(preload?.id ?? -1);
    await fake.until(() => ofType("started").length === 2);
    expect(ofType("started")[1]).toEqual({ type: "started", item: B, gapless: true });
  });

  test("respawn failures back off and retry", async () => {
    await engine.start();
    let spawnAttempts = 0;
    spawn = (argv) => {
      spawnAttempts++;
      if (spawnAttempts < 3) return { exited: Promise.resolve(1), kill: () => {} };
      return fake.spawn(argv);
    };
    fake.crash();
    await fake.until(() => ofType("recovered").length === 1);
    expect(spawnAttempts).toBe(3);
    expect(ofType("crashed")).toHaveLength(1);
  });

  test("stop sends quit and never respawns", async () => {
    await engine.start();
    await engine.stop();
    expect(names()).toContain("quit");
    expect(fake.alive).toBe(false);
    expect(engine.pid).toBeUndefined();
    expect(fake.spawns).toHaveLength(1);
    expect(ofType("crashed")).toEqual([]);
    expect(existsSync(join(dir, "mpv.sock"))).toBe(false);
    await expect(engine.play()).rejects.toThrow("not running");
  });
});
