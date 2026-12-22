import { afterEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { SpotifyConnectEngine } from "../../../src/daemon/engine/spotify-connect.ts";
import { SpotifyPlaybackError } from "../../../src/daemon/engine/spotify.ts";
import type { EngineEvent } from "../../../src/daemon/engine/types.ts";
import type { Playable } from "../../../src/providers/types.ts";
import {
  FakeSpotify,
  type FakeSpotifyOptions,
  FakeTime,
  playerApi,
} from "../../fakes/spotify-player.ts";

const A = "spotify:track:4uLU6hMCjMI75M1A2tKUQC";
const B = "spotify:track:1301WleyT98MSxVHPZCA6M";
const OTHER = "spotify:track:7ouMYWpwJ422jRcDASZB7P";
const LEN = 20_000;
const DESKTOP = "dev-desktop";

const item = (uri: string, deviceId = DESKTOP): Extract<Playable, { kind: "connect" }> => ({
  kind: "connect",
  uri,
  deviceId,
});

let engine: SpotifyConnectEngine | undefined;
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

function setup(
  opts: Partial<FakeSpotifyOptions> & {
    watching?: boolean;
    deviceVolume?: boolean;
    kind?: "librespot";
  } = {},
) {
  const time = new FakeTime();
  const fake = new FakeSpotify({ now: time.now, durations: { [A]: LEN, [B]: LEN }, ...opts });
  const h = {
    time,
    fake,
    watching: opts.watching ?? true,
    events: [] as { t: number; e: EngineEvent }[],
    engine: undefined as unknown as SpotifyConnectEngine,
    /** Events of one type since the start (or since `from`). */
    of<T extends EngineEvent["type"]>(type: T, from = 0): Extract<EngineEvent, { type: T }>[] {
      return h.events
        .slice(from)
        .map((x) => x.e)
        .filter((e): e is Extract<EngineEvent, { type: T }> => e.type === type);
    },
    polls: () => fake.requests("GET", "me/player").length,
  };
  h.engine = new SpotifyConnectEngine({
    api: playerApi(fake, time.clock),
    log: nullLogger,
    watching: () => h.watching,
    deviceVolume: opts.deviceVolume ?? true,
    ...(opts.kind && { kind: opts.kind }),
    now: time.now,
    timers: time.timers,
  });
  engine = h.engine;
  h.engine.on((e) => h.events.push({ t: time.t, e }));
  return h;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );
}

describe("loading", () => {
  test("plays at once from the start position; the position moves on and polling learns the duration", async () => {
    const h = setup();
    await h.engine.load(item(A), { startMs: 3000 });
    expect(h.fake.truth()).toMatchObject({
      deviceId: DESKTOP,
      uri: A,
      playing: true,
      progressMs: 3000,
    });
    expect(h.of("started")).toEqual([{ type: "started", item: item(A), gapless: false }]);
    expect(h.engine.state()).toMatchObject({ idle: false, paused: false });
    await h.time.advance(2000);
    expect(h.engine.state()).toMatchObject({ positionMs: 5000, durationMs: LEN });
  });

  test("paused: nothing reaches the device until play, which starts where a seek put it", async () => {
    const h = setup();
    await h.engine.load(item(A), { startMs: 4000, paused: true });
    expect(h.of("started")).toHaveLength(1);
    expect(h.engine.state()).toMatchObject({ idle: false, paused: true, positionMs: 4000 });
    await h.engine.seek(9000);
    await h.time.advance(10_000);
    expect(h.fake.calls).toEqual([]);
    expect(h.engine.state().positionMs).toBe(9000);
    await h.engine.play();
    expect(h.fake.requests("PUT", "me/player/play").map((c) => c.body)).toEqual([
      { uris: [A], position_ms: 9000 },
    ]);
    expect(h.engine.state().paused).toBe(false);
  });

  test("another release of the track (linked_from) is still ours", async () => {
    const h = setup({ durations: { [A]: 600_000, [B]: 600_000 } });
    h.fake.relink[A] = B;
    await h.engine.load(item(A));
    await h.time.advance(8000);
    expect(h.engine.state()).toMatchObject({ paused: false, positionMs: 8000 });
  });

  test("a free account: load throws premium and the engine stays idle", async () => {
    const h = setup({ premium: false });
    const e = await rejection(h.engine.load(item(A)));
    expect(e).toBeInstanceOf(SpotifyPlaybackError);
    expect((e as SpotifyPlaybackError).reason).toBe("premium");
    expect(h.engine.state().idle).toBe(true);
    expect(h.of("started")).toEqual([]);
  });

  test("a track the device won't play: failed with `track` once Spotify had time to start it", async () => {
    const h = setup({ lagMs: 1000 });
    h.fake.unplayable.add(A);
    await h.engine.load(item(A));
    await h.time.advance(6000);
    const [failed] = h.of("failed");
    expect((failed?.cause as SpotifyPlaybackError).reason).toBe("track");
    expect(h.of("ended")).toEqual([]);
    expect(h.engine.state().idle).toBe(true);
  });
});

describe("polling", () => {
  test("every second while watched, every 5 s otherwise, never while paused by wv", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(10_000);
    const watched = h.polls();
    expect(watched).toBeGreaterThanOrEqual(9);
    expect(watched).toBeLessThanOrEqual(11);
    h.watching = false;
    await h.time.advance(20_000);
    expect(h.polls() - watched).toBeLessThanOrEqual(5);
    expect(h.polls() - watched).toBeGreaterThanOrEqual(3);
    await h.engine.pause();
    const before = h.polls();
    await h.time.advance(60_000);
    expect(h.polls()).toBe(before);
  });

  test("Spotify's lagging state doesn't undo a seek or a resume", async () => {
    const h = setup({ lagMs: 1800, durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(5000);
    await h.engine.seek(100_000);
    for (let i = 0; i < 6; i++) {
      await h.time.advance(500);
      expect(Math.abs(h.engine.state().positionMs - (100_000 + (i + 1) * 500))).toBeLessThan(300);
    }
    await h.engine.pause();
    await h.time.advance(5000);
    await h.engine.play();
    const from = h.events.length;
    await h.time.advance(4000);
    expect(h.engine.state().paused).toBe(false);
    expect(h.of("state", from).every((e) => !e.state.paused)).toBe(true);
  });

  test("position: at most 4 Hz, never backwards from jitter, a real jump is followed", async () => {
    const h = setup({ lagMs: 700, durations: { [A]: 600_000 } });
    h.fake.jitterMs = 700;
    await h.engine.load(item(A));
    await h.time.advance(15_000);
    const pos = h.events.filter((x) => x.e.type === "position");
    for (let i = 1; i < pos.length; i++) {
      const [a, b] = [pos[i - 1]!, pos[i]!];
      expect(b.t - a.t).toBeGreaterThanOrEqual(250);
      expect((b.e as { positionMs: number }).positionMs).toBeGreaterThanOrEqual(
        (a.e as { positionMs: number }).positionMs,
      );
    }
    expect(pos.length).toBeGreaterThan(40);
    h.fake.user.seek(300_000);
    await h.time.advance(3000);
    expect(Math.abs(h.engine.state().positionMs - 303_000)).toBeLessThanOrEqual(700);
  });

  test("play resumes what the device holds; after a long pause it loads the track again", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(5000);
    await h.engine.pause();
    await h.time.advance(5000);
    await h.engine.play();
    expect(h.fake.requests("PUT", "me/player/play").map((c) => c.body)).toEqual([
      { uris: [A], position_ms: 0 },
      undefined,
    ]);
    await h.time.advance(5000);
    await h.engine.pause();
    const at = h.engine.state().positionMs;
    await h.time.advance(120_000);
    await h.engine.play();
    expect(h.fake.requests("PUT", "me/player/play").at(-1)?.body).toEqual({
      uris: [A],
      position_ms: at,
    });
    expect(h.fake.truth()).toMatchObject({ uri: A, playing: true, progressMs: at });
  });

  test("a rate-limited poll waits as told, without failing the track", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    h.fake.rateLimit(1, 20);
    await h.time.advance(15_000);
    expect(h.polls()).toBe(1);
    await h.time.advance(10_000);
    expect(h.polls()).toBeGreaterThan(1);
    expect(h.of("failed")).toEqual([]);
  });

  test("a short outage is ridden out; a long one fails the track as unavailable", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    h.fake.down = true;
    await h.time.advance(8000);
    h.fake.down = false;
    await h.time.advance(2000);
    expect(h.of("failed")).toEqual([]);
    h.fake.down = true;
    await h.time.advance(30_000);
    const [failed] = h.of("failed");
    expect((failed?.cause as SpotifyPlaybackError).reason).toBe("unavailable");
    expect(h.engine.state().idle).toBe(true);
  });
});

describe("end of track", () => {
  test("the device stops at the end: ended, idle", async () => {
    const h = setup({ autoplay: [], watching: false });
    await h.engine.load(item(A));
    await h.time.advance(LEN + 2000);
    expect(h.of("ended")).toHaveLength(1);
    expect(h.engine.state()).toMatchObject({ idle: true, paused: false });
    expect(h.fake.requests("PUT", "me/player/pause")).toEqual([]);
  });

  test("Spotify's autoplay moves on by itself: ended, and the device is silenced", async () => {
    const h = setup({ lagMs: 1000 });
    await h.engine.load(item(A));
    await h.time.advance(LEN + 3000);
    expect(h.of("ended")).toHaveLength(1);
    expect(h.fake.requests("PUT", "me/player/pause")).toHaveLength(1);
    expect(h.fake.truth()?.playing).toBe(false);
  });

  test("a preloaded track follows gaplessly", async () => {
    const h = setup();
    await h.engine.load(item(A));
    await h.engine.preload(item(B));
    await h.time.advance(LEN + 1500);
    expect(h.of("started")).toEqual([
      { type: "started", item: item(A), gapless: false },
      { type: "started", item: item(B), gapless: true },
    ]);
    expect(h.of("ended")).toEqual([]);
    expect(h.fake.truth()).toMatchObject({ uri: B, playing: true });
    expect(h.engine.state().positionMs).toBeLessThan(2000);
  });
});

describe("the user on another device", () => {
  test("pause, resume and volume on the phone are reflected", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(4000);
    expect(h.engine.state().deviceVolume).toBe(60);
    h.fake.user.pause();
    await h.time.advance(1500);
    expect(h.engine.state().paused).toBe(true);
    const at = h.engine.state().positionMs;
    expect(Math.abs(at - 4000)).toBeLessThan(500);
    h.fake.user.volume(DESKTOP, 25);
    h.fake.user.resume();
    await h.time.advance(1500);
    expect(h.engine.state()).toMatchObject({ paused: false, deviceVolume: 25 });
    expect(h.fake.requests("PUT", "me/player/play")).toHaveLength(1);
  });

  test("another track started there: held paused at the last position, no ended, play puts ours back", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(10_000);
    h.fake.user.play(OTHER, "dev-phone");
    await h.time.advance(2000);
    expect(h.engine.state()).toMatchObject({ idle: false, paused: true });
    const held = h.engine.state().positionMs;
    expect(Math.abs(held - 10_000)).toBeLessThan(1500);
    const polls = h.polls();
    await h.time.advance(30_000);
    expect(h.polls()).toBe(polls);
    expect(h.of("ended")).toEqual([]);
    expect(h.fake.requests("PUT", "me/player/pause")).toEqual([]);
    await h.engine.play();
    expect(h.fake.requests("PUT", "me/player/play").at(-1)?.body).toEqual({
      uris: [A],
      position_ms: held,
    });
    expect(h.fake.truth()).toMatchObject({ deviceId: DESKTOP, uri: A, playing: true });
  });

  test("the device going away mid-track is a pause, not an end", async () => {
    const h = setup({ durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(5000);
    h.fake.disconnect(DESKTOP);
    await h.time.advance(2000);
    expect(h.engine.state()).toMatchObject({ idle: false, paused: true });
    expect(h.of("ended")).toEqual([]);
    expect(h.of("failed")).toEqual([]);
  });
});

describe("unload", () => {
  test("pauses the device while it plays our track", async () => {
    const h = setup();
    await h.engine.load(item(A));
    await h.time.advance(5000);
    await h.engine.unload();
    expect(h.fake.truth()?.playing).toBe(false);
    expect(h.engine.state().idle).toBe(true);
  });

  test("leaves the device alone when it plays something else by now", async () => {
    const h = setup({ watching: false, durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(5500);
    h.fake.user.play(OTHER, DESKTOP);
    await h.engine.unload();
    expect(h.fake.requests("PUT", "me/player/pause")).toEqual([]);
    expect(h.fake.truth()).toMatchObject({ uri: OTHER, playing: true });
  });
});

describe("volume", () => {
  test("Connect devices: mute is volume 0 and back to the device's own volume", async () => {
    const h = setup();
    await h.engine.load(item(A));
    await h.time.advance(1500);
    await h.engine.setMuted(true);
    expect(h.fake.devices.get(DESKTOP)?.volume).toBe(0);
    expect(h.engine.state()).toMatchObject({ muted: true, deviceVolume: 0 });
    await h.time.advance(1500);
    await h.engine.setMuted(false);
    expect(h.fake.devices.get(DESKTOP)?.volume).toBe(60);
    expect(h.engine.state()).toMatchObject({ muted: false, deviceVolume: 60 });
  });

  test("librespot: wv's volume is set on the device before it plays", async () => {
    const h = setup({ deviceVolume: false, kind: "librespot" });
    await h.engine.setVolume(35);
    await h.engine.load(item(A));
    expect(h.fake.calls.map((c) => c.path).slice(0, 2)).toEqual([
      "me/player/volume",
      "me/player/play",
    ]);
    expect(h.fake.devices.get(DESKTOP)?.volume).toBe(35);
    expect(h.engine.state().deviceVolume).toBeUndefined();
  });
});

describe("device events", () => {
  test("end_of_track ends at once; a later autoplay track is paused", async () => {
    const h = setup({ kind: "librespot", deviceVolume: false, durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(3000);
    h.engine.onDeviceEvent({ type: "ended", uri: A });
    expect(h.of("ended")).toHaveLength(1);
    h.engine.onDeviceEvent({ type: "playing", uri: OTHER, positionMs: 0 });
    await h.time.flush();
    expect(h.fake.requests("PUT", "me/player/pause")).toHaveLength(1);
  });

  test("exact positions correct the prediction; an unavailable track fails", async () => {
    const h = setup({ kind: "librespot", deviceVolume: false, durations: { [A]: 600_000 } });
    await h.engine.load(item(A));
    await h.time.advance(1000);
    h.engine.onDeviceEvent({ type: "paused", uri: A, positionMs: 777 });
    expect(h.engine.state()).toMatchObject({ paused: true, positionMs: 777 });
    h.engine.onDeviceEvent({ type: "unavailable", uri: A });
    const [failed] = h.of("failed");
    expect((failed?.cause as SpotifyPlaybackError).reason).toBe("track");
  });
});
