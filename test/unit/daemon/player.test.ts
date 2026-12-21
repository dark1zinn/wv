import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { perceptualVolume, Player } from "../../../src/daemon/player.ts";
import { openDb } from "../../../src/db/index.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import type { Notifications } from "../../../src/ipc/protocol.ts";
import { FakeEngine } from "../../fakes/engine.ts";

function addTrack(db: Database, n: number, durationMs = 200_000): number {
  return upsertScannedFile(
    db,
    {
      path: `/music/${n}.opus`,
      size: 1000 + n,
      mtimeMs: 0,
      quickHash: `h${n}`,
      format: "opus",
      bitrate: 160_000,
      durationMs,
      title: `Song ${n}`,
      artists: ["Artist"],
      album: "Album",
      albumArtist: "Artist",
      year: 2020,
      trackNo: n,
      discNo: 1,
      isrc: null,
      rgTrackGain: null,
    },
    0,
  );
}

let db: Database;
let engine: FakeEngine;
let events: { topic: string; params: unknown }[];
let ids: number[];
let now: number;

function makePlayer(playback = defaultConfig.playback) {
  return new Player({
    db,
    log: nullLogger,
    playback,
    engineFactory: () => engine,
    emit: <T extends keyof Notifications>(topic: T, params: Notifications[T]) =>
      void events.push({ topic, params }),
    now: () => now,
    rng: () => 0,
  });
}

/** Let fire-and-forget handlers (preload, advance) settle. */
const settle = () => Bun.sleep(0);

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  engine = new FakeEngine();
  events = [];
  now = 1_000;
  ids = [1, 2, 3].map((n) => addTrack(db, n));
});

describe("Player", () => {
  test("play loads the first track and starts the engine once with the user volume", async () => {
    const p = makePlayer();
    const s = await p.play({ trackIds: ids });
    expect(s.status).toBe("playing");
    expect(s.track?.title).toBe("Song 1");
    expect(engine.calls).toEqual([
      "start",
      `volume ${perceptualVolume(70)}`,
      "muted false",
      "load /music/1.opus",
    ]);
    await p.next();
    expect(engine.calls.filter((c) => c === "start")).toHaveLength(1);
  });

  test("preloads inside the last 30 s and follows a gapless transition", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    engine.setState({ idle: false, paused: false, durationMs: 200_000 });
    engine.emit({ type: "position", positionMs: 100_000 });
    await settle();
    expect(engine.preloaded).toBeNull();
    engine.emit({ type: "position", positionMs: 180_000 });
    await settle();
    expect(engine.calls.at(-1)).toBe("preload /music/2.opus");
    engine.advanceGapless();
    expect(p.snapshot().track?.title).toBe("Song 2");
    expect(p.snapshot().index).toBe(1);
    expect(events.some((e) => e.topic === "track.changed")).toBe(true);
  });

  test("a queue edit drops a stale preload", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    engine.setState({ durationMs: 10_000 });
    engine.emit({ type: "position", positionMs: 1_000 });
    await settle();
    expect(engine.preloaded).not.toBeNull();
    await p.queueAdd({ trackIds: [ids[2]!], position: "next" });
    await settle();
    expect(engine.calls).toContain("clearPreload");
    expect(engine.calls.at(-1)).toBe("preload /music/3.opus");
  });

  test("ended advances, and the end of the queue stops", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids, startIndex: 2 });
    engine.emit({ type: "ended" });
    await settle();
    expect(p.status()).toBe("stopped");
    expect(engine.calls.at(-1)).toBe("unload");
  });

  test("repeat one replays the same track when it ends", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    await p.repeat({ mode: "one" });
    engine.emit({ type: "ended" });
    await settle();
    expect(engine.calls.filter((c) => c === "load /music/1.opus")).toHaveLength(2);
  });

  test("a failed preload becomes current so playback continues after it", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    engine.setState({ durationMs: 10_000 });
    engine.emit({ type: "position", positionMs: 1_000 });
    await settle();
    engine.emit({ type: "failed", item: { kind: "file", path: "/music/2.opus" }, error: "boom" });
    engine.emit({ type: "ended" });
    await settle();
    expect(engine.calls.at(-1)).toBe("load /music/3.opus");
    expect(events.some((e) => e.topic === "toast")).toBe(true);
  });

  test("prev restarts past 3 s, otherwise goes back", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids, startIndex: 1 });
    engine.setState({ durationMs: 200_000, paused: false });
    engine.emit({ type: "position", positionMs: 10_000 });
    await p.prev();
    expect(engine.calls.at(-1)).toBe("seek 0");
    engine.emit({ type: "position", positionMs: 1_000 });
    await p.prev();
    expect(engine.calls.at(-1)).toBe("load /music/1.opus");
  });

  test("seek clamps and supports deltas and fractions", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    engine.setState({ durationMs: 200_000, paused: true });
    engine.emit({ type: "position", positionMs: 5_000 });
    await p.seek({ deltaMs: -10_000 });
    expect(engine.calls.at(-1)).toBe("seek 0");
    await p.seek({ fraction: 0.5 });
    expect(engine.calls.at(-1)).toBe("seek 100000");
    await p.seek({ ms: 999_999 });
    expect(engine.calls.at(-1)).toBe("seek 200000");
  });

  test("volume uses the perceptual curve and clamps", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    expect((await p.volume({ delta: 50 })).volume).toBe(100);
    expect(engine.calls.at(-1)).toBe("volume 100");
    await p.volume({ value: 50 });
    expect(engine.calls.at(-1)).toBe(`volume ${perceptualVolume(50)}`);
    expect(perceptualVolume(50)).toBeCloseTo(32.99, 1);
  });

  test("state survives a restart and resumes paused at the saved position", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids, startIndex: 1 });
    await p.volume({ value: 40 });
    await p.shuffle({ on: true });
    engine.emit({ type: "position", positionMs: 42_000 });
    await p.shutdown();

    engine = new FakeEngine();
    const r = makePlayer();
    r.restore();
    const s = r.snapshot();
    expect(s).toMatchObject({
      status: "paused",
      positionMs: 42_000,
      volume: 40,
      shuffle: true,
      index: 1,
    });
    expect(s.track?.title).toBe("Song 2");
    expect(engine.calls).toEqual([]);
    await r.play({});
    expect(engine.calls.at(-1)).toBe("load /music/2.opus @42000");
  });

  test("removing the current item loads the one that took its place", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    const before = engine.calls.length;
    await p.queueRemove({ indices: [0] });
    expect(engine.calls.slice(before)).toEqual(["load /music/2.opus"]);
    await p.queueClear();
    expect(p.status()).toBe("stopped");
  });

  test("playing an empty queue is NOT_FOUND", async () => {
    const p = makePlayer();
    await expect(p.play({})).rejects.toMatchObject({ code: -32001 });
  });

  test("tracks without a local file are skipped", async () => {
    const p = makePlayer();
    db.run("DELETE FROM local_files WHERE path = '/music/1.opus'");
    await p.play({ trackIds: ids });
    expect(engine.calls.at(-1)).toBe("load /music/2.opus");
    expect(events.find((e) => e.topic === "toast")).toBeDefined();
  });
});
