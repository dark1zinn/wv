import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { Player, type PlayerOptions } from "../../../src/daemon/player.ts";
import { type Resolution, Resolver } from "../../../src/daemon/resolve.ts";
import { openDb } from "../../../src/db/index.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import type { Notifications } from "../../../src/ipc/protocol.ts";
import type { Playable } from "../../../src/providers/types.ts";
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

function makePlayer(playback = defaultConfig.playback, resolver?: PlayerOptions["resolver"]) {
  return new Player({
    db,
    log: nullLogger,
    playback,
    resolver:
      resolver ??
      new Resolver({
        db,
        log: nullLogger,
        sources: () => ["local"],
        ytmusic: null,
        streams: null,
        fileExists: () => true,
      }),
    catalog: new Catalog({ db, log: nullLogger, ytmusic: null }),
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
    expect(engine.calls).toEqual(["start", "volume 70", "muted false", "load /music/1.opus"]);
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

  test("louder unmutes, quieter and a fixed volume don't", async () => {
    const p = makePlayer();
    await p.mute({ on: true });
    expect(await p.volume({ delta: -5 })).toMatchObject({ volume: 65, muted: true });
    expect(await p.volume({ value: 50 })).toMatchObject({ volume: 50, muted: true });
    expect(await p.volume({ delta: 5 })).toMatchObject({ volume: 55, muted: false });
  });

  test("volume clamps", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    expect((await p.volume({ delta: 50 })).volume).toBe(100);
    expect(engine.calls.at(-1)).toBe("volume 100");
    await p.volume({ value: 50 });
    expect(engine.calls.at(-1)).toBe("volume 50");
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

  test("play with an index jumps within the queue without rebuilding it", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    const undo = p.queueView().canUndo;
    const s = await p.play({ index: 2 });
    expect(engine.calls.at(-1)).toBe("load /music/3.opus");
    expect(s).toMatchObject({ index: 2, queueLength: ids.length });
    expect(p.queueView().canUndo).toBe(undo);
    await expect(p.play({ index: ids.length })).rejects.toMatchObject({ code: -32602 });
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

/** Streams every track as `https://s/<id>/<n>`; can fail or hold resolutions. */
class FakeResolver {
  resolves: string[] = [];
  invalidated: number[] = [];
  prefetched: number[][] = [];
  fail: Record<number, RpcError> = {};
  gates: Record<number, Promise<void>> = {};
  #n = 0;
  async resolve(trackId: number, opts: { fresh?: boolean } = {}): Promise<Resolution> {
    this.resolves.push(`${trackId}${opts.fresh ? " fresh" : ""}`);
    await this.gates[trackId];
    const err = this.fail[trackId];
    if (err) throw err;
    return {
      item: {
        kind: "url",
        url: `https://s/${trackId}/${++this.#n}`,
        format: { codec: "opus", bitrateKbps: 128 },
      },
      source: "ytmusic",
      confidence: null,
      flagged: false,
    };
  }
  prefetch(trackIds: number[]) {
    this.prefetched.push(trackIds);
  }
  invalidate(trackId: number) {
    this.invalidated.push(trackId);
  }
  spotifyFailed() {}
  spotifyPlays() {}
  async stream(videoId: string): Promise<Playable> {
    return { kind: "url", url: `https://p/${videoId}` };
  }
}

describe("Player with streams", () => {
  test("a stream that fails to load is invalidated and re-resolved once, at the same position", async () => {
    const r = new FakeResolver();
    const p = makePlayer(defaultConfig.playback, r);
    await p.play({ trackIds: [ids[0]!] });
    engine.emit({ type: "position", positionMs: 30_000 });
    engine.emit({ type: "failed", item: engine.loaded!, error: "HTTP 403" });
    await settle();
    expect(r.invalidated).toEqual([ids[0]!]);
    expect(r.resolves.at(-1)).toBe(`${ids[0]} fresh`);
    expect(engine.calls.at(-1)).toBe(`load https://s/${ids[0]}/2 @30000`);
    expect(p.snapshot().track?.source).toBe("ytmusic");

    // The fresh URL fails too: skip (the queue ends, so playback stops).
    engine.emit({ type: "failed", item: engine.loaded!, error: "HTTP 403" });
    await settle();
    expect(engine.calls.at(-1)).toBe("unload");
    expect(p.status()).toBe("stopped");
  });

  test("an explicit play that can't resolve anything fails with the reason", async () => {
    const r = new FakeResolver();
    r.fail[ids[0]!] = new RpcError(RpcCode.NOT_FOUND, "no confident YouTube Music match");
    const p = makePlayer(defaultConfig.playback, r);
    await expect(p.play({ trackIds: [ids[0]!] })).rejects.toThrow(
      "no confident YouTube Music match",
    );
    expect(p.status()).toBe("stopped");
  });

  test("an unplayable track is skipped when the next one plays", async () => {
    const r = new FakeResolver();
    r.fail[ids[0]!] = new RpcError(RpcCode.NOT_FOUND, "gone");
    const p = makePlayer(defaultConfig.playback, r);
    const s = await p.play({ trackIds: ids });
    expect(s.track?.title).toBe("Song 2");
    expect(events.find((e) => e.topic === "toast")?.params).toMatchObject({
      text: 'Couldn\'t play "Song 1" — skipped (gone)',
    });
  });

  test("a provider-wide failure (throttling) stops on the track instead of skipping through the queue", async () => {
    const r = new FakeResolver();
    for (const id of ids)
      r.fail[id] = new RpcError(RpcCode.PROVIDER_ERROR, "YouTube is throttling requests", {
        provider: "ytmusic",
        scope: "provider",
      });
    const p = makePlayer(defaultConfig.playback, r);
    await expect(p.play({ trackIds: ids })).rejects.toThrow("YouTube is throttling requests");
    expect(r.resolves).toEqual([String(ids[0])]);
    expect(p.snapshot()).toMatchObject({ status: "stopped", index: 0 });
    const toasts = events.filter((e) => e.topic === "toast").map((e) => e.params);
    expect(toasts).toEqual([
      { level: "error", text: "Can't play: YouTube is throttling requests" },
    ]);

    // `next` while throttled also stays put (and says why) instead of walking the queue.
    delete r.fail[ids[0]!];
    await p.play({});
    await expect(p.next()).rejects.toThrow("YouTube is throttling requests");
    expect(r.resolves.slice(-1)).toEqual([String(ids[1])]);
    expect(p.snapshot()).toMatchObject({ status: "stopped", index: 1 });
  });

  test("the end of the old track while the next one resolves doesn't skip ahead", async () => {
    const r = new FakeResolver();
    const p = makePlayer(defaultConfig.playback, r);
    await p.play({ trackIds: ids });
    const gate = Promise.withResolvers<void>();
    r.gates[ids[1]!] = gate.promise;
    const next = p.next();
    await settle();
    engine.emit({ type: "ended" });
    gate.resolve();
    await next;
    await settle();
    expect(p.snapshot().track?.title).toBe("Song 2");
    expect(engine.calls.filter((c) => c.startsWith("load"))).toHaveLength(2);
  });

  test("while the next item resolves, status shows it from 0 with its own duration", async () => {
    const r = new FakeResolver();
    const p = makePlayer(defaultConfig.playback, r);
    await p.play({ trackIds: ids });
    engine.setState({ durationMs: 321_000 });
    engine.emit({ type: "position", positionMs: 40_000 });
    db.run("UPDATE tracks SET duration_ms = 212000 WHERE id = ?", [ids[1]!]);
    const gate = Promise.withResolvers<void>();
    r.gates[ids[1]!] = gate.promise;
    const next = p.next();
    await settle();
    // The old item still reports positions; they don't belong to the new one.
    engine.emit({ type: "position", positionMs: 41_000 });
    expect(p.snapshot()).toMatchObject({ index: 1, positionMs: 0, durationMs: 212_000 });
    expect(p.snapshot().track?.title).toBe("Song 2");
    gate.resolve();
    await next;
  });

  test("a newer load wins over one still resolving", async () => {
    const r = new FakeResolver();
    const p = makePlayer(defaultConfig.playback, r);
    const gate = Promise.withResolvers<void>();
    r.gates[ids[0]!] = gate.promise;
    const first = p.play({ trackIds: [ids[0]!] });
    await settle();
    await p.play({ trackIds: [ids[2]!] });
    gate.resolve();
    await first;
    expect(engine.calls.filter((c) => c.startsWith("load"))).toEqual([
      `load https://s/${ids[2]}/1`,
    ]);
    expect(p.snapshot().track?.title).toBe("Song 3");
  });

  test("starting a track prefetches the next two", async () => {
    const r = new FakeResolver();
    const p = makePlayer(defaultConfig.playback, r);
    await p.play({ trackIds: ids });
    expect(r.prefetched.at(-1)).toEqual([ids[1]!, ids[2]!]);
  });
});

describe("Player stream info", () => {
  test("a local file reports its codec and bitrate; nothing loaded reports null", async () => {
    const p = makePlayer();
    expect(p.snapshot().stream).toBeNull();
    await p.play({ trackIds: ids });
    expect(p.snapshot().stream).toEqual({ codec: "opus", bitrateKbps: 160 });
    await p.stop();
    expect(p.snapshot().stream).toBeNull();
  });

  test("a stream reports what yt-dlp resolved", async () => {
    const p = makePlayer(defaultConfig.playback, new FakeResolver());
    await p.play({ trackIds: ids });
    expect(p.snapshot().stream).toEqual({ codec: "opus", bitrateKbps: 128 });
  });
});

describe("Player match preview", () => {
  // The preview timer runs on fake time; real sleeps and setImmediate would hang under it, so only microtasks drain.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const drain = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  const expire = async () => {
    vi.advanceTimersByTime(20);
    await drain();
  };

  test("plays the video, then resumes the track where it was without touching the queue", async () => {
    const p = makePlayer(defaultConfig.playback, new FakeResolver());
    await p.play({ trackIds: ids });
    engine.emit({ type: "position", positionMs: 30_000 });
    const queue = p.queueView();
    await p.preview("vid", 0.02);
    expect(engine.calls.at(-1)).toBe("load https://p/vid");
    // Engine reports about the preview don't move the queue item.
    engine.emit({ type: "position", positionMs: 5_000 });
    expect(p.snapshot()).toMatchObject({ status: "playing", positionMs: 30_000, index: 0 });
    await expire();
    expect(engine.calls.at(-1)).toBe(`load https://s/${ids[0]}/1 @30000`);
    expect(p.status()).toBe("playing");
    expect(p.queueView()).toEqual(queue);
  });

  test("a paused track comes back paused", async () => {
    const p = makePlayer(defaultConfig.playback, new FakeResolver());
    await p.play({ trackIds: ids });
    await p.pause();
    engine.setState({ paused: true, positionMs: 12_000 });
    await p.preview("vid", 0.02);
    expect(p.status()).toBe("paused");
    await expire();
    expect(engine.calls.at(-1)).toBe(`load https://s/${ids[0]}/1 @12000 paused`);
    expect(p.status()).toBe("paused");
  });

  test("a second preview replaces the first and still goes back to the track once", async () => {
    const p = makePlayer(defaultConfig.playback, new FakeResolver());
    await p.play({ trackIds: ids });
    engine.emit({ type: "position", positionMs: 7_000 });
    await p.preview("a", 0.02);
    await p.preview("b", 0.02);
    await expire();
    expect(engine.calls.filter((c) => c.startsWith("load"))).toEqual([
      `load https://s/${ids[0]}/1`,
      "load https://p/a",
      "load https://p/b",
      `load https://s/${ids[0]}/1 @7000`,
    ]);
  });

  test("a transport command ends the preview first and cancels its timer", async () => {
    const p = makePlayer(defaultConfig.playback, new FakeResolver());
    await p.play({ trackIds: ids });
    engine.emit({ type: "position", positionMs: 9_000 });
    await p.preview("vid", 0.02);
    await p.pause();
    expect(engine.calls.slice(-2)).toEqual([`load https://s/${ids[0]}/1 @9000`, "pause"]);
    await expire();
    expect(engine.calls.at(-1)).toBe("pause");
  });

  test("the preview ending early goes back at once; with nothing loaded the engine is unloaded", async () => {
    const p = makePlayer(defaultConfig.playback, new FakeResolver());
    await p.play({ trackIds: ids });
    await p.preview("vid", 10);
    engine.emit({ type: "ended" });
    await drain();
    expect(engine.calls.at(-1)).toBe(`load https://s/${ids[0]}/1`);
    expect(p.snapshot().index).toBe(0);

    await p.stop();
    await p.preview("vid", 0.02);
    await expire();
    expect(engine.calls.at(-1)).toBe("unload");
    expect(p.status()).toBe("stopped");
  });
});
