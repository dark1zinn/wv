import type { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { SpotifyPlaybackError, type SpotifySource } from "../../../src/daemon/engine/spotify.ts";
import { EngineSwitch } from "../../../src/daemon/engine/switch.ts";
import { perceptualVolume } from "../../../src/daemon/engine/volume.ts";
import { Player } from "../../../src/daemon/player.ts";
import { Resolver } from "../../../src/daemon/resolve.ts";
import { openDb } from "../../../src/db/index.ts";
import { insertProviderTrack } from "../../../src/db/repo/library.ts";
import { upsertLink } from "../../../src/db/repo/links.ts";
import { FakeEngine, fakeSpotifyEngine } from "../../fakes/engine.ts";

/** Spotify and mpv in one queue: the real player, resolver and switch over two fake engines. */

let db: Database;
let mpv: FakeEngine;
let spotify: ReturnType<typeof fakeSpotifyEngine>;
let engines: EngineSwitch;
let player: Player;
let resolver: Resolver;
let source: SpotifySource & { on: boolean; fail: Error | null };
let down: string[];
let now: number;

/** A track linked on YouTube Music and, unless `ytOnly`, on Spotify. */
function track(n: number, ytOnly = false): number {
  const id = insertProviderTrack(
    db,
    {
      provider: "ytmusic",
      id: `yt${n}`,
      title: `Song ${n}`,
      artists: [{ name: "Artist" }],
      durationMs: 200_000,
    },
    0,
  );
  const link = { trackId: id, kind: null, method: "exact", confidence: 1 } as const;
  upsertLink(db, { ...link, provider: "ytmusic", externalId: `yt${n}` }, 0);
  if (!ytOnly) upsertLink(db, { ...link, provider: "spotify", externalId: `sp${n}` }, 0);
  return id;
}

/** Fire-and-forget handlers (moving on, reloading) settle. */
const settle = () => Bun.sleep(1);
const loads = (e: FakeEngine) => e.calls.filter((c) => c.startsWith("load"));

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  mpv = new FakeEngine();
  spotify = fakeSpotifyEngine();
  down = [];
  now = 1_000_000;
  source = {
    on: true,
    fail: null,
    enabled: () => source.on,
    report: () => {},
    playable: async (id) => {
      if (source.fail) throw source.fail;
      return { kind: "connect", uri: `spotify:track:${id}`, deviceId: "d1" };
    },
  };
  resolver = new Resolver({
    db,
    log: nullLogger,
    sources: () => ["local", "ytmusic"],
    ytmusic: null,
    streams: {
      format: "best",
      resolve: async (id) => ({
        url: `https://yt/${id}`,
        headers: {},
        expiresAt: now + 6 * 3_600_000,
        format: { codec: "opus" },
        formatId: "251",
        durationMs: null,
        availableAt: now,
      }),
    },
    spotify: source,
    onSpotifyDown: (m) => down.push(m),
    now: () => now,
  });
  engines = new EngineSwitch({ log: nullLogger, mpv: () => mpv, spotify: () => spotify });
  player = new Player({
    db,
    log: nullLogger,
    playback: defaultConfig.playback,
    resolver,
    catalog: new Catalog({ db, log: nullLogger, ytmusic: null }),
    engineFactory: () => engines,
    emit: () => {},
    now: () => now,
    rng: () => 0,
  });
});

test("a mixed queue plays each track on its engine, one at a time, and moves on by itself", async () => {
  const [a, b, c] = [track(1), track(2, true), track(3)];
  await player.play({ trackIds: [a, b, c] });
  expect(loads(spotify)).toEqual(["load spotify:track:sp1"]);
  expect(player.snapshot()).toMatchObject({
    engine: "spotify-connect",
    status: "playing",
    track: { source: "spotify" },
    stream: { codec: null },
  });
  // mpv never started: a missing mpv doesn't matter for Spotify tracks.
  expect(mpv.calls).toEqual([]);

  // Near its end the next (YouTube) item is held for mpv; it loads once Spotify is done.
  spotify.setState({ durationMs: 200_000, positionMs: 190_000 });
  spotify.emit({ type: "position", positionMs: 190_000 });
  await settle();
  expect(mpv.calls).toEqual([]);
  spotify.emit({ type: "ended" });
  await settle();
  expect(loads(mpv)).toEqual(["load https://yt/yt2"]);
  expect(spotify.calls.at(-1)).toBe("unload");
  expect(player.snapshot()).toMatchObject({ engine: "mpv", index: 1, positionMs: 0 });

  await player.next();
  expect(player.snapshot()).toMatchObject({ engine: "spotify-connect", index: 2 });
  expect(mpv.calls.at(-1)).toBe("unload");
  // What the silent engine still says doesn't count.
  mpv.emit({ type: "ended" });
  await settle();
  expect(player.snapshot()).toMatchObject({ index: 2, status: "playing" });
});

test("Spotify refusing plays the same track from YouTube Music, says so once, and is asked again later", async () => {
  const ids = [track(1), track(2), track(3)];
  spotify.failLoad = new SpotifyPlaybackError("no-device", "no Spotify device online");
  await player.play({ trackIds: ids });
  expect(loads(mpv)).toEqual(["load https://yt/yt1"]);
  expect(player.snapshot()).toMatchObject({
    index: 0,
    engine: "mpv",
    track: { source: "ytmusic" },
  });
  await player.next();
  expect(loads(spotify)).toHaveLength(1);
  expect(down).toEqual(["no Spotify device online"]);

  now += 31_000;
  source.fail = new SpotifyPlaybackError("no-device", "no Spotify device online");
  await player.next();
  expect(player.snapshot()).toMatchObject({ index: 2, engine: "mpv" });
  expect(down).toHaveLength(1);

  now += 31_000;
  source.fail = null;
  await player.play({ index: 1 });
  expect(player.snapshot()).toMatchObject({ index: 1, engine: "spotify-connect" });
});

test("a track Spotify can't play falls through alone; the next one is still tried", async () => {
  spotify.failLoad = new SpotifyPlaybackError("track", "not available in your region");
  await player.play({ trackIds: [track(1), track(2)] });
  expect(player.snapshot().engine).toBe("mpv");
  await player.next();
  expect(player.snapshot()).toMatchObject({ index: 1, engine: "spotify-connect" });
  expect(down).toEqual([]);
});

test("losing Spotify mid-track goes on from YouTube Music at the same position", async () => {
  await player.play({ trackIds: [track(1), track(2)] });
  spotify.emit({ type: "position", positionMs: 60_000 });
  spotify.emit({
    type: "failed",
    item: spotify.loaded!,
    error: "gone",
    cause: new SpotifyPlaybackError("unavailable", "Spotify stopped answering"),
  });
  await settle();
  expect(loads(mpv)).toEqual(["load https://yt/yt1 @60000"]);
  expect(player.snapshot()).toMatchObject({ index: 0, status: "playing", engine: "mpv" });
  expect(down).toEqual(["Spotify stopped answering"]);
});

test("resuming on a device that went away goes on from YouTube Music", async () => {
  await player.play({ trackIds: [track(1)] });
  spotify.emit({ type: "position", positionMs: 30_000 });
  await player.pause();
  spotify.setState({ paused: true, positionMs: 30_000 });
  spotify.failPlay = new SpotifyPlaybackError("no-device", "your phone is offline");
  expect(await player.play({})).toMatchObject({ engine: "mpv", status: "playing" });
  expect(loads(mpv)).toEqual(["load https://yt/yt1 @30000"]);
});

test("a held Spotify track that fails is played from YouTube Music, not skipped", async () => {
  await player.play({ trackIds: [track(1, true), track(2), track(3, true)] });
  mpv.setState({ durationMs: 200_000, positionMs: 190_000 });
  mpv.emit({ type: "position", positionMs: 190_000 });
  await settle();
  spotify.failLoad = new SpotifyPlaybackError("premium", "Spotify Premium required");
  mpv.emit({ type: "ended" });
  await settle();
  expect(loads(mpv).at(-1)).toBe("load https://yt/yt2");
  expect(player.snapshot()).toMatchObject({ index: 1, status: "playing" });
});

test("turning Spotify off mid-track moves it to mpv at its position; paused stays paused", async () => {
  await player.play({ trackIds: [track(1)] });
  spotify.emit({ type: "position", positionMs: 45_000 });
  spotify.setState({ paused: true, positionMs: 45_000 });
  source.on = false;
  await engines.resetSpotify();
  resolver.resetSpotify();
  await player.sourcesChanged();
  expect(loads(mpv)).toEqual(["load https://yt/yt1 @45000 paused"]);
  expect(spotify.calls.at(-1)).toBe("stop");
});

test("a Connect device keeps its own volume, and mpv gets wv's back", async () => {
  await player.volume({ value: 50 });
  await player.play({ trackIds: [track(1), track(2, true)] });
  expect(spotify.calls.some((c) => c.startsWith("volume"))).toBe(false);
  spotify.setState({ deviceVolume: 80 });
  expect(player.snapshot().volume).toBe(80);
  await player.volume({ delta: -10 });
  expect(spotify.calls.at(-1)).toBe("volume 70");

  await player.next();
  mpv.setState({ idle: false });
  expect(mpv.calls.findLast((c) => c.startsWith("volume"))).toBe(`volume ${perceptualVolume(50)}`);
  expect(player.snapshot().volume).toBe(50);

  await player.prev();
  spotify.setState({ deviceVolume: null });
  await expect(player.volume({ value: 10 })).rejects.toThrow("no remote volume");
});

test("librespot is wv's own device: it follows wv's volume", async () => {
  spotify = fakeSpotifyEngine("librespot");
  await player.volume({ value: 40 });
  await player.play({ trackIds: [track(1)] });
  expect(spotify.calls).toContain("volume 40");
});

test("sources.order decides whether Spotify goes before local files or after YouTube Music", async () => {
  const id = track(1);
  const at = async (order: string[], on = true) => {
    source.on = on;
    const r = new Resolver({
      db,
      log: nullLogger,
      sources: () => order,
      ytmusic: null,
      streams: {
        format: "b",
        resolve: async () => ({
          url: "https://yt",
          headers: {},
          expiresAt: now + 1e9,
          format: { codec: "opus" },
          formatId: "1",
          durationMs: null,
          availableAt: now,
        }),
      },
      spotify: source,
      now: () => now,
    });
    return (await r.resolve(id)).source;
  };
  expect(await at(["local", "ytmusic"])).toBe("spotify");
  expect(await at(["ytmusic", "spotify"])).toBe("ytmusic");
  // Listing it isn't enough: it has to be turned on.
  expect(await at(["spotify", "ytmusic"], false)).toBe("ytmusic");
});
