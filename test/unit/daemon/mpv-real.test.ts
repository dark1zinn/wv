import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { MpvEngine } from "../../../src/daemon/engine/mpv.ts";
import type { EngineEvent } from "../../../src/daemon/engine/types.ts";
import type { Playable } from "../../../src/providers/types.ts";

const mpv = Bun.which("mpv");
const ffmpeg = Bun.which("ffmpeg");

/** Real mpv with `--ao=null` (plays in real time, no sound device). Skipped without mpv/ffmpeg. */
describe.skipIf(!mpv || !ffmpeg)("MpvEngine (real mpv)", () => {
  let dir: string;
  let engine: MpvEngine;
  let A: Playable;
  let B: Playable;
  const listeners = new Set<(e: EngineEvent) => void>();

  /** Resolve with the first event matching `pred` from now on. */
  const next = <T extends EngineEvent["type"]>(
    type: T,
    pred: (e: Extract<EngineEvent, { type: T }>) => boolean = () => true,
    timeoutMs = 5000,
  ): Promise<Extract<EngineEvent, { type: T }>> => {
    const { promise, resolve, reject } = Promise.withResolvers<Extract<EngineEvent, { type: T }>>();
    const timer = setTimeout(() => {
      listeners.delete(listener);
      reject(new Error(`no ${type} event within ${timeoutMs} ms`));
    }, timeoutMs);
    const listener = (e: EngineEvent) => {
      if (e.type !== type) return;
      const ev = e as Extract<EngineEvent, { type: T }>;
      if (!pred(ev)) return;
      clearTimeout(timer);
      listeners.delete(listener);
      resolve(ev);
    };
    listeners.add(listener);
    return promise;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-mpv-real-"));
    for (const [name, f] of [
      ["a.flac", 440],
      ["b.flac", 660],
    ] as const) {
      const p = Bun.spawn(
        [
          ffmpeg ?? "ffmpeg",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `sine=f=${f}:d=3`,
          join(dir, name),
        ],
        { stdout: "ignore", stderr: "ignore" },
      );
      expect(await p.exited).toBe(0);
    }
    A = { kind: "file", path: join(dir, "a.flac") };
    B = { kind: "file", path: join(dir, "b.flac") };
    engine = new MpvEngine({
      mpvPath: mpv ?? "mpv",
      socketPath: join(dir, "mpv.sock"),
      log: nullLogger,
      normalize: "off", // loudnorm's 3 s lookahead stalls on files this short
      gapless: true,
      eq: { preset: "bass", custom: [] },
      extraArgs: ["--ao=null"],
    });
    engine.on((e) => {
      for (const l of listeners) l(e);
    });
    await engine.start();
  });

  afterAll(async () => {
    await engine?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("load → started, seek, pause/resume", async () => {
    const started = next("started");
    await engine.load(A);
    expect(await started).toEqual({ type: "started", item: A, gapless: false });

    const pos = next("position", (e) => e.positionMs >= 1500);
    await engine.seek(1500);
    await pos;

    const paused = next("state", (e) => e.state.paused);
    await engine.pause();
    await paused;
    const at = engine.state().positionMs;
    expect(at).toBeGreaterThanOrEqual(1500);
    await engine.play();
    await next("position", (e) => e.positionMs > at);
    expect(engine.state()).toMatchObject({ idle: false, paused: false, durationMs: 3000 });
  });

  test("preload starts gaplessly, then ended when idle", async () => {
    const gapless = next("started", (e) => e.gapless);
    await engine.preload(B);
    expect(await gapless).toEqual({ type: "started", item: B, gapless: true });
    await next("ended", undefined, 5000);
    expect(engine.state().idle).toBe(true);
  }, 10_000);

  test("SIGKILL of mpv → recovered within 2 s near the previous position", async () => {
    const started = next("started");
    await engine.load(A, { startMs: 500 });
    await started;
    await next("position", (e) => e.positionMs >= 1000);
    const pid = engine.pid;
    expect(pid).toBeNumber();
    const before = engine.state().positionMs;

    const crashed = next("crashed");
    const recovered = next("recovered", undefined, 2000);
    const t0 = performance.now();
    process.kill(pid ?? 0, "SIGKILL");
    await crashed;
    await recovered;
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(engine.pid).not.toBe(pid);

    const resumed = await next("position", (e) => e.positionMs > 0);
    expect(Math.abs(resumed.positionMs - before)).toBeLessThan(1000);
    expect(engine.state()).toMatchObject({ idle: false, paused: false });
  }, 10_000);
});
