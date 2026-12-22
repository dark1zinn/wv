import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { type DownloadRunner, DownloadService } from "../../../src/daemon/downloads.ts";
import { SpotifyPlaybackError, type SpotifySource } from "../../../src/daemon/engine/spotify.ts";
import type { Network, NetworkListener } from "../../../src/daemon/network.ts";
import { Player } from "../../../src/daemon/player.ts";
import { Resolver } from "../../../src/daemon/resolve.ts";
import { StreamService } from "../../../src/daemon/streams.ts";
import { openDb } from "../../../src/db/index.ts";
import { getDownload } from "../../../src/db/repo/downloads.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import { getCachedStream, linksForTrack, upsertLink } from "../../../src/db/repo/links.ts";
import type { Notifications } from "../../../src/ipc/protocol.ts";
import { DirectStreamError } from "../../../src/providers/ytmusic/stream.ts";
import type { ResolvedStream } from "../../../src/tools/ytdlp.ts";
import type { DownloadDone, DownloadJob } from "../../../src/workers/download.ts";
import { FakeEngine } from "../../fakes/engine.ts";
import { fakeToolEnv } from "../../fakes/tools.ts";

/** The network monitor as seen by its users: `internet` is what a probe would find. */
class FakeNetwork implements Network {
  online = true;
  internet = true;
  probes = 0;
  #listeners = new Set<NetworkListener>();
  async suspect(): Promise<boolean> {
    if (!this.online) return false;
    this.probes++;
    if (!this.internet) this.#set(false);
    return this.online;
  }
  onChange(fn: NetworkListener) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
  /** The connection drops and wv already knows. */
  down() {
    this.internet = false;
    this.#set(false);
  }
  up() {
    this.internet = true;
    this.#set(true);
  }
  #set(online: boolean) {
    this.online = online;
    for (const fn of this.#listeners) fn(online, 0);
  }
}

const NOW = 1_800_000_000_000;
const FORMAT = "bestaudio";

const stream = (videoId: string): ResolvedStream => ({
  url: `https://s/${videoId}`,
  headers: {},
  expiresAt: NOW + 6 * 60 * 60_000,
  format: { codec: "opus" },
  formatId: "251",
  durationMs: 200_000,
  availableAt: NOW,
});

/** Let fire-and-forget handlers (failure checks, advance) settle. */
const settle = () => Bun.sleep(0);

let db: Database;
let engine: FakeEngine;
let net: FakeNetwork;
let toasts: string[];
let streamCalls: string[];
let spotifyReports: unknown[];
let spotifyDown: string[];
/** Track ids by number; odd = stream only (linked to video `v<n>`), even = local file. */
let t: Record<number, number>;
const local = new Set<string>();

function addTrack(n: number): number {
  const id = upsertScannedFile(
    db,
    {
      path: `/music/${n}.opus`,
      size: 1000 + n,
      mtimeMs: 0,
      quickHash: `h${n}`,
      format: "opus",
      bitrate: 160_000,
      durationMs: 200_000,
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
  if (n % 2 === 0) local.add(`/music/${n}.opus`);
  else {
    upsertLink(
      db,
      {
        trackId: id,
        provider: "ytmusic",
        externalId: `v${n}`,
        kind: "song",
        method: "matcher",
        confidence: 0.9,
      },
      0,
    );
    upsertLink(
      db,
      {
        trackId: id,
        provider: "spotify",
        externalId: `sp${n}`,
        kind: null,
        method: "isrc",
        confidence: 1,
      },
      0,
    );
  }
  return id;
}

function makePlayer(o: { sources?: string[]; spotify?: boolean; deviceKnown?: boolean } = {}) {
  const spotify: SpotifySource = {
    enabled: () => o.spotify ?? false,
    playable: async (id) => {
      // A device picked earlier needs no request.
      if (!net.internet && !o.deviceKnown)
        throw new SpotifyPlaybackError("unavailable", "network unreachable");
      return { kind: "connect", uri: `spotify:track:${id}`, deviceId: "d1" };
    },
    report: (f) => void spotifyReports.push(f),
  };
  const resolver = new Resolver({
    db,
    log: nullLogger,
    sources: () => o.sources ?? ["local", "ytmusic"],
    spotify,
    onSpotifyDown: (m) => void spotifyDown.push(m),
    ytmusic: {
      candidates: async () => {
        throw new Error("every test track is linked");
      },
    },
    streams: {
      format: FORMAT,
      resolve: async (videoId) => {
        streamCalls.push(videoId);
        if (!net.internet) throw new Error("getaddrinfo ENOTFOUND www.youtube.com");
        return stream(videoId);
      },
    },
    network: net,
    now: () => NOW,
    fileExists: (p) => local.has(p),
  });
  return new Player({
    db,
    log: nullLogger,
    playback: defaultConfig.playback,
    resolver,
    catalog: new Catalog({ db, log: nullLogger, ytmusic: null }),
    engineFactory: () => engine,
    emit: <T extends keyof Notifications>(topic: T, params: Notifications[T]) => {
      if (topic === "toast") toasts.push((params as Notifications["toast"]).text);
    },
    network: net,
    now: () => NOW,
    rng: () => 0,
  });
}

const loads = () => engine.calls.filter((c) => c.startsWith("load "));

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  engine = new FakeEngine();
  net = new FakeNetwork();
  toasts = [];
  streamCalls = [];
  spotifyReports = [];
  spotifyDown = [];
  local.clear();
  t = {};
  for (const n of [1, 2, 3, 4]) t[n] = addTrack(n);
});

describe("offline playback", () => {
  test("a mixed queue plays the local files, with one toast for the tracks passed over", async () => {
    net.down();
    const p = makePlayer();
    const s = await p.play({ trackIds: [t[1]!, t[2]!, t[3]!, t[4]!] });
    expect(s).toMatchObject({ status: "playing", index: 1 });
    engine.emit({ type: "ended" });
    await settle();
    expect(p.snapshot()).toMatchObject({ status: "playing", index: 3 });
    expect(loads()).toEqual(["load /music/2.opus", "load /music/4.opus"]);
    expect(toasts).toEqual(["No internet connection: playing local files only (1 track skipped)"]);
    // Nothing that needs the internet was even asked.
    expect(streamCalls).toEqual([]);
    expect(net.probes).toBe(0);
  });

  test("with nothing playable it stays on the item at its position, and play continues there once online", async () => {
    net.down();
    const p = makePlayer();
    await expect(p.play({ trackIds: [t[1]!, t[3]!], atMs: 42_000 })).rejects.toThrow(
      'no internet connection, and "Song 1" has no local file',
    );
    expect(p.snapshot()).toMatchObject({ status: "paused", index: 0, positionMs: 42_000 });
    expect(loads()).toEqual([]);
    expect(toasts).toEqual(["No internet connection: nothing to play offline"]);

    net.up();
    const s = await p.play({});
    expect(s).toMatchObject({ status: "playing", index: 0 });
    expect(loads()).toEqual(["load https://s/v1 @42000"]);
  });

  test("a stream that drops mid-track pauses at its position; nothing is held against the video", async () => {
    const p = makePlayer();
    await p.play({ trackIds: [t[1]!, t[3]!] });
    engine.emit({ type: "position", positionMs: 60_000 });
    net.internet = false;
    engine.emit({ type: "failed", item: engine.loaded!, error: "tcp: connection reset" });
    await settle();
    expect(p.snapshot()).toMatchObject({ status: "paused", index: 0, positionMs: 60_000 });
    expect(engine.calls.at(-1)).toBe("unload");
    expect(toasts).toEqual(["Lost the internet connection: paused"]);
    expect(linksForTrack(db, t[1]!, "ytmusic").map((l) => l.externalId)).toEqual(["v1"]);
    expect(getCachedStream(db, "ytmusic", "v1", FORMAT)).not.toBeNull();
    // No fresh resolve after the failure (v3 is the prefetch).
    expect(streamCalls).toEqual(["v1", "v3"]);

    net.up();
    await p.play({});
    expect(loads().at(-1)).toBe("load https://s/v1 @60000");
  });

  test("a stream that ends early for lack of internet pauses instead of moving on", async () => {
    const p = makePlayer();
    await p.play({ trackIds: [t[1]!, t[2]!] });
    engine.setState({ idle: false, paused: false, durationMs: 200_000 });
    engine.emit({ type: "position", positionMs: 90_000 });
    net.internet = false;
    engine.emit({ type: "ended" });
    await settle();
    expect(p.snapshot()).toMatchObject({ status: "paused", index: 0, positionMs: 90_000 });
    expect(loads()).toEqual(["load https://s/v1"]);
  });

  test("repeat all cycles through the local files without looping on the rest", async () => {
    net.down();
    const p = makePlayer();
    await p.repeat({ mode: "all" });
    await p.play({ trackIds: [t[1]!, t[2]!, t[3]!] });
    engine.emit({ type: "ended" });
    await settle();
    expect(loads()).toEqual(["load /music/2.opus", "load /music/2.opus"]);
    expect(p.snapshot().index).toBe(1);
    expect(toasts).toHaveLength(1);
  });

  test("repeat one and shuffle with nothing playable stop after one pass", async () => {
    net.down();
    const p = makePlayer();
    await p.repeat({ mode: "one" });
    await p.shuffle({ on: true });
    await expect(p.play({ trackIds: [t[1]!, t[3]!] })).rejects.toThrow("no internet connection");
    expect(p.status()).toBe("paused");
    await p.repeat({ mode: "all" });
    await expect(p.play({})).rejects.toThrow("no internet connection");
    expect(loads()).toEqual([]);
  });

  test("an outage found by a failed Spotify lookup is not held against Spotify", async () => {
    const p = makePlayer({ sources: ["local", "spotify", "ytmusic"], spotify: true });
    net.internet = false;
    const s = await p.play({ trackIds: [t[1]!, t[2]!] });
    expect(s.index).toBe(1);
    expect(spotifyReports).toEqual([]);
    expect(spotifyDown).toEqual([]);
    expect(streamCalls).toEqual([]);

    net.up();
    await p.play({ index: 0 });
    expect(loads().at(-1)).toBe("load spotify:track:sp1");
  });

  test("Spotify failing to load for lack of internet passes over the track without a cooldown", async () => {
    const p = makePlayer({
      sources: ["local", "spotify", "ytmusic"],
      spotify: true,
      deviceKnown: true,
    });
    net.internet = false;
    engine.failLoad = new SpotifyPlaybackError("unavailable", "network unreachable");
    const s = await p.play({ trackIds: [t[1]!, t[2]!] });
    expect(s.index).toBe(1);
    expect(loads()).toEqual(["load spotify:track:sp1", "load /music/2.opus"]);
    expect(spotifyReports).toEqual([]);
    expect(spotifyDown).toEqual([]);
  });

  test("a Spotify cooldown from around the outage is lifted when the internet is back", async () => {
    const p = makePlayer({
      sources: ["local", "spotify", "ytmusic"],
      spotify: true,
      deviceKnown: true,
    });
    // The probe still answers: this one is held against Spotify.
    engine.failLoad = new SpotifyPlaybackError("unavailable", "Spotify didn't answer");
    await p.play({ trackIds: [t[1]!, t[2]!] });
    expect(loads()).toEqual(["load spotify:track:sp1", "load https://s/v1"]);
    expect(spotifyDown).toHaveLength(1);

    net.down();
    net.up();
    await p.play({ index: 0 });
    expect(loads().at(-1)).toBe("load spotify:track:sp1");
  });

  test("a failed stream lookup during an outage keeps the link and starts no cooldown", async () => {
    const p = makePlayer();
    net.internet = false;
    const s = await p.play({ trackIds: [t[1]!, t[2]!] });
    expect(s.index).toBe(1);
    expect(streamCalls).toEqual(["v1"]);
    expect(linksForTrack(db, t[1]!, "ytmusic")).toHaveLength(1);
    expect(toasts).toEqual(["No internet connection: playing local files only (1 track skipped)"]);

    net.up();
    await p.play({ index: 0 });
    expect(loads().at(-1)).toBe("load https://s/v1");
  });
});

describe("offline streams", () => {
  test("a direct stream failing for lack of internet neither waits for yt-dlp nor pauses the shortcut", async () => {
    let direct = 0;
    let ytdlp = 0;
    const s = new StreamService({
      db,
      log: nullLogger,
      ytdlp: defaultConfig.ytdlp,
      toolEnv: fakeToolEnv({}),
      managed: {
        binDir: "/data/bin",
        platform: "linux",
        arch: "x64",
        fetch: (async () => {
          throw new Error("offline");
        }) as unknown as typeof fetch,
      },
      selfPath: "/usr/bin/wv",
      runtimeDir: "/nonexistent",
      network: net,
      now: () => NOW,
      direct: {
        resolve: async (videoId) => {
          direct++;
          if (!net.internet) throw new DirectStreamError("broken", "fetch failed");
          return stream(videoId);
        },
      },
      run: async () => {
        ytdlp++;
        throw new Error("yt-dlp isn't wanted here");
      },
    });
    net.internet = false;
    for (let i = 0; i < 4; i++)
      await expect(s.resolve("v1")).rejects.toThrow("no internet connection");
    expect(ytdlp).toBe(0);
    net.up();
    expect((await s.resolve("v1")).url).toBe("https://s/v1");
    expect(direct).toBe(5);
  });
});

describe("offline downloads", () => {
  class Runner implements DownloadRunner {
    jobs: number[] = [];
    async run(job: DownloadJob): Promise<DownloadDone> {
      this.jobs.push(job.jobId);
      if (!net.internet) throw new Error("Unable to download webpage: connection reset");
      return {
        path: `/music/${job.relPath}`,
        size: 1000,
        mtimeMs: 1,
        quickHash: `d${job.jobId}`,
        bitrate: 128_000,
        gainDb: null,
      };
    }
    cancel() {}
    async close() {}
  }

  function downloads(runner: Runner, dropped: string[]) {
    // Stream-only tracks: the scan's file rows would count as downloaded.
    db.run("DELETE FROM local_files WHERE path NOT IN ('/music/2.opus', '/music/4.opus')");
    const config = structuredClone(defaultConfig);
    config.library.embed_lyrics = false;
    return new DownloadService({
      db,
      log: nullLogger,
      config,
      libraryRoot: "/music",
      partialDir: "/nonexistent/partial",
      artDir: "/nonexistent/art",
      resolver: {
        videoCandidates: async (id) => [{ videoId: `v${id}`, automatic: true }],
        dropVideo: (v) => void dropped.push(v),
        confirmVideo: () => {},
      },
      tools: async () => ({
        ytdlp: { bin: "yt-dlp", runtime: { kind: "none" } },
        ffmpeg: "ffmpeg",
        ffprobe: null,
      }),
      runner,
      network: net,
      emit: () => {},
      now: () => NOW,
      random: () => 0.5,
    });
  }

  test("queued jobs wait while offline and run once the internet is back", async () => {
    const runner = new Runner();
    const svc = downloads(runner, []);
    net.down();
    await svc.start();
    const [id] = svc.enqueue([t[1]!]).ids;
    await svc.idle();
    expect(runner.jobs).toEqual([]);
    expect(getDownload(db, id!)).toMatchObject({ status: "queued", attempts: 0 });

    net.up();
    await svc.idle();
    expect(getDownload(db, id!)?.status).toBe("done");
    await svc.close();
  });

  test("a job the outage broke waits with its attempt given back and nothing dropped", async () => {
    const runner = new Runner();
    const dropped: string[] = [];
    const svc = downloads(runner, dropped);
    await svc.start();
    net.internet = false;
    const [id] = svc.enqueue([t[1]!]).ids;
    await svc.idle();
    expect(runner.jobs).toEqual([id!]);
    expect(getDownload(db, id!)).toMatchObject({
      status: "queued",
      attempts: 0,
      nextAt: null,
      error: "waiting for the internet connection",
    });
    expect(dropped).toEqual([]);

    net.up();
    await svc.idle();
    expect(getDownload(db, id!)?.status).toBe("done");
    expect(runner.jobs).toEqual([id!, id!]);
    await svc.close();
  });
});
