import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { SpotifyConnectEngine } from "../../../src/daemon/engine/spotify-connect.ts";
import { EngineSwitch } from "../../../src/daemon/engine/switch.ts";
import { Player } from "../../../src/daemon/player.ts";
import { Resolver } from "../../../src/daemon/resolve.ts";
import { SpotifySourceService } from "../../../src/daemon/spotify-source.ts";
import { openDb } from "../../../src/db/index.ts";
import { insertProviderTrack } from "../../../src/db/repo/library.ts";
import { upsertLink } from "../../../src/db/repo/links.ts";
import { FakeEngine } from "../../fakes/engine.ts";
import { FakeSpotify, FakeTime, playerApi } from "../../fakes/spotify-player.ts";

/**
 * Spotify as a source from the queue down to HTTP (M9 acceptance): everything but mpv and Spotify itself is real, and
 * the fake Spotify keeps its own clock-driven playback like the real one.
 */

const LEN = 60_000;
const A = "4uLU6hMCjMI75M1A2tKUQC";
const C = "1301WleyT98MSxVHPZCA6M";

let db: Database;
let time: FakeTime;
let fake: FakeSpotify;
let mpv: FakeEngine;
let player: Player;
let toasts: string[];

function track(n: number, spotifyId?: string): number {
  const id = insertProviderTrack(
    db,
    {
      provider: "ytmusic",
      id: `yt${n}`,
      title: `Song ${n}`,
      artists: [{ name: "Artist" }],
      durationMs: LEN,
    },
    0,
  );
  const link = { trackId: id, kind: null, method: "exact", confidence: 1 } as const;
  upsertLink(db, { ...link, provider: "ytmusic", externalId: `yt${n}` }, 0);
  if (spotifyId) upsertLink(db, { ...link, provider: "spotify", externalId: spotifyId }, 0);
  return id;
}

function setup(opts: { premium?: boolean } = {}) {
  db = openDb(":memory:", { log: nullLogger });
  time = new FakeTime();
  fake = new FakeSpotify({
    now: time.now,
    durations: { [`spotify:track:${A}`]: LEN, [`spotify:track:${C}`]: LEN },
    ...opts,
  });
  mpv = new FakeEngine();
  toasts = [];
  const api = playerApi(fake, time.clock);
  const config = { enabled: true, engine: "spotify-connect", device: "" } as const;
  const source = new SpotifySourceService({
    config,
    api: () => api,
    librespot: null,
    log: nullLogger,
    now: time.now,
  });
  player = new Player({
    db,
    log: nullLogger,
    playback: defaultConfig.playback,
    resolver: new Resolver({
      db,
      log: nullLogger,
      sources: () => ["local", "ytmusic"],
      ytmusic: null,
      streams: {
        format: "best",
        resolve: async (id) => ({
          url: `https://yt/${id}`,
          headers: {},
          expiresAt: time.now() + 6 * 3_600_000,
          format: { codec: "opus" },
          formatId: "251",
          durationMs: null,
          availableAt: time.now(),
        }),
      },
      spotify: source,
      onSpotifyDown: (m) => toasts.push(m),
      now: time.now,
    }),
    catalog: new Catalog({ db, log: nullLogger, ytmusic: null }),
    engineFactory: () =>
      new EngineSwitch({
        log: nullLogger,
        mpv: () => mpv,
        spotify: () =>
          new SpotifyConnectEngine({
            api,
            log: nullLogger,
            watching: () => true,
            deviceVolume: true,
            now: time.now,
            timers: time.timers,
          }),
      }),
    emit: () => {},
    now: time.now,
    rng: () => 0,
  });
}

/** Run a player call while the fake clock moves (requests may wait for the rate limiter). */
async function run<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.finally(() => (done = true)).catch(() => {});
  for (let i = 0; i < 100 && !done; i++) await time.advance(50);
  return p;
}

beforeEach(() => setup());
afterEach(() => player.shutdown());

test("Spotify → YouTube Music → Spotify in one queue, each starting when the last one ends", async () => {
  await run(player.play({ trackIds: [track(1, A), track(2), track(3, C)] }));
  await time.advance(5_000);
  expect(fake.truth()).toMatchObject({ playing: true, uri: `spotify:track:${A}` });
  const s = player.snapshot();
  expect(s).toMatchObject({ engine: "spotify-connect", status: "playing", index: 0 });
  expect(Math.abs(player.positionMs() - fake.truth()!.progressMs)).toBeLessThan(1_500);

  await run(player.pause());
  expect(fake.truth()!.playing).toBe(false);
  await run(player.seek({ ms: 50_000 }));
  await run(player.play({}));
  await time.advance(3_000);
  expect(fake.truth()).toMatchObject({ playing: true });
  expect(fake.truth()!.progressMs).toBeGreaterThan(50_000);

  // The end of the Spotify track hands over to mpv, and Spotify stays silent (no autoplay on top of it).
  await time.advance(12_000);
  expect(mpv.loaded).toEqual(expect.objectContaining({ url: "https://yt/yt2" }));
  expect(player.snapshot()).toMatchObject({ engine: "mpv", index: 1, status: "playing" });
  await time.advance(5_000);
  expect(fake.truth()?.playing ?? false).toBe(false);

  mpv.emit({ type: "ended" });
  await time.advance(3_000);
  expect(fake.truth()).toMatchObject({ playing: true, uri: `spotify:track:${C}` });
  expect(player.snapshot()).toMatchObject({ engine: "spotify-connect", index: 2 });
});

test("a free account plays everything from YouTube Music and is told once", async () => {
  await player.shutdown();
  setup({ premium: false });
  await run(player.play({ trackIds: [track(1, A), track(2, C)] }));
  expect(player.snapshot()).toMatchObject({ engine: "mpv", status: "playing", index: 0 });
  await run(player.next());
  expect(player.snapshot()).toMatchObject({ engine: "mpv", status: "playing", index: 1 });
  expect(toasts).toHaveLength(1);
  expect(toasts[0]).toContain("Premium");
});
