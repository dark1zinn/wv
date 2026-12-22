import { beforeEach, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { type PlaybackChange, PlaybackHub } from "../../../src/daemon/integrations/hub.ts";
import { openDb } from "../../../src/db/index.ts";
import type { PlayerSnapshot, TrackInfo } from "../../../src/ipc/protocol.ts";

let now: number;
let snap: PlayerSnapshot;
let hub: PlaybackHub;
let changes: PlaybackChange[];

const track = (id: number) => ({ id, title: `T${id}` }) as TrackInfo;

function state(
  p: Partial<PlayerSnapshot>,
  topic: "player.state" | "player.position" = "player.state",
) {
  snap = { ...snap, sampledAt: now, ...p };
  hub.notify(topic, snap as never);
}

beforeEach(() => {
  now = 1_000_000;
  snap = {
    status: "stopped",
    track: null,
    positionMs: 0,
    durationMs: 200_000,
    sampledAt: now,
  } as PlayerSnapshot;
  hub = new PlaybackHub({
    db: openDb(":memory:", { log: nullLogger }),
    log: nullLogger,
    snapshot: () => snap,
    now: () => now,
  });
  changes = [];
  hub.onPlayback((_, c) => changes.push(c));
});

test("tells track, status and position changes apart, and ignores steady progress", () => {
  state({ status: "playing", track: track(1), positionMs: 0 });
  expect(changes).toEqual([{ track: true, status: true, jumpMs: 0 }]);
  changes.length = 0;
  for (let i = 1; i <= 20; i++) {
    now += 250;
    state({ positionMs: i * 250 }, "player.position");
  }
  expect(changes).toEqual([]);
  now += 250;
  state({ positionMs: 90_000 });
  expect(changes).toEqual([{ track: false, status: false, jumpMs: 84_750 }]);
  state({ status: "paused" });
  now += 60_000;
  // Paused time is not progress.
  state({ status: "playing" });
  expect(changes.slice(1)).toEqual([
    { track: false, status: true, jumpMs: 0 },
    { track: false, status: true, jumpMs: 0 },
  ]);
});

test("repeat one starting over is a jump, another track is not", () => {
  state({ status: "playing", track: track(1), positionMs: 199_000 });
  now += 1000;
  state({ positionMs: 0 }, "player.position");
  state({ track: track(2), positionMs: 0 });
  expect(changes.slice(1)).toEqual([
    { track: false, status: false, jumpMs: -200_000 },
    { track: true, status: false, jumpMs: 0 },
  ]);
});

test("a listener that throws doesn't stop the others or reach the player", () => {
  const seen: number[] = [];
  hub.onPlayback(() => {
    throw new Error("broken");
  });
  hub.onPlayback(() => seen.push(1));
  expect(() => state({ status: "playing", track: track(1) })).not.toThrow();
  expect(seen).toEqual([1]);
});
