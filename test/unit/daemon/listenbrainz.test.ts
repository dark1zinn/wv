import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { Logger } from "../../../src/core/log.ts";
import { nullLogger } from "../../../src/core/log.ts";
import type { SecretStore } from "../../../src/core/secrets.ts";
import { PlaybackHub } from "../../../src/daemon/integrations/hub.ts";
import {
  LISTENBRAINZ_TOKEN_SECRET,
  ListenBrainzService,
} from "../../../src/daemon/integrations/listenbrainz.ts";
import { openDb } from "../../../src/db/index.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import { upsertLink } from "../../../src/db/repo/links.ts";
import { countQueuedListens } from "../../../src/db/repo/listenbrainz.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import type { PlayerSnapshot, PlayerStatus, TrackInfo } from "../../../src/ipc/protocol.ts";

const T0 = 1_800_000_000_000;
const TOKEN = "tok-1234";

interface Sent {
  type: string;
  payload: {
    listened_at?: number;
    track_metadata: {
      track_name: string;
      artist_name: string;
      additional_info: Record<string, unknown>;
    };
  }[];
}

let db: Database;
let snap: PlayerSnapshot;
let hub: PlaybackHub;
let secrets: Map<string, string>;
let sent: Sent[];
let respond: (url: string, body?: Sent) => Response;
let logs: string[];
let svc: ListenBrainzService;
const ids: number[] = [];

const log: Logger = {
  debug: () => {},
  info: (m) => logs.push(m),
  warn: (m) => logs.push(m),
  error: (m) => logs.push(m),
  child: () => log,
};

const store: SecretStore = {
  backend: "file",
  get: async (n) => secrets.get(n) ?? null,
  set: async (n, v) => void secrets.set(n, v),
  delete: async (n) => secrets.delete(n),
};

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  let body: Sent | undefined;
  if (init?.body) {
    const b = JSON.parse(String(init.body)) as { listen_type: string; payload: Sent["payload"] };
    body = { type: b.listen_type, payload: b.payload };
    sent.push(body);
  }
  expect(new Headers(init?.headers).get("Authorization")).toStartWith("Token ");
  return respond(url, body);
}) as typeof fetch;

function track(i: number, durationMs = 200_000): TrackInfo {
  return {
    id: ids[i]!,
    title: `Song ${i}`,
    artists: ["Artist", "Guest"],
    album: "Album",
    year: null,
    durationMs,
    source: "local",
    path: null,
    services: [],
    local: true,
    liked: [],
    confidence: null,
  };
}

function emit(t: TrackInfo | null, status: PlayerStatus, positionMs?: number): void {
  const now = Date.now();
  const pos =
    positionMs ??
    (snap.status === "playing" ? snap.positionMs + (now - snap.sampledAt) : snap.positionMs);
  snap = {
    ...snap,
    track: t,
    status,
    positionMs: pos,
    durationMs: t?.durationMs ?? null,
    sampledAt: now,
  };
  hub.notify("player.state", snap);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await settle();
}

function listens(): Sent[] {
  return sent.filter((s) => s.type !== "playing_now");
}

async function service(): Promise<ListenBrainzService> {
  svc = new ListenBrainzService({
    hub,
    secrets: store,
    log,
    db,
    fetch: fakeFetch,
    now: () => Date.now(),
    baseUrl: "http://lb.test",
  });
  svc.start();
  await settle();
  return svc;
}

beforeEach(() => {
  jest.useFakeTimers({ now: T0 });
  db = openDb(":memory:", { log: nullLogger });
  ids.length = 0;
  for (let i = 0; i < 3; i++)
    ids.push(
      upsertScannedFile(
        db,
        {
          path: `/m/${i}.opus`,
          size: 1,
          mtimeMs: 0,
          quickHash: `h${i}`,
          format: "opus",
          bitrate: 160_000,
          durationMs: 200_000,
          title: `Song ${i}`,
          artists: ["Artist", "Guest"],
          album: "Album",
          albumArtist: "Artist",
          year: 2001,
          trackNo: i + 1,
          discNo: 1,
          isrc: i === 0 ? "USXXX0000001" : null,
          rgTrackGain: null,
        },
        0,
      ),
    );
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
    sampledAt: T0,
    stream: null,
  };
  hub = new PlaybackHub({ db, log: nullLogger, snapshot: () => snap, now: () => Date.now() });
  secrets = new Map([[LISTENBRAINZ_TOKEN_SECRET, TOKEN]]);
  sent = [];
  logs = [];
  respond = () => Response.json({ status: "ok" });
});

afterEach(async () => {
  await svc.close();
  jest.useRealTimers();
});

describe("ListenBrainzService: when a listen counts", () => {
  test("after more than half the track, pauses not counted; playing_now once, after skips settle", async () => {
    await service();
    emit(track(1), "playing");
    await advance(300);
    emit(track(0), "playing");
    await advance(1000);
    expect(sent.map((s) => [s.type, s.payload[0]!.track_metadata.track_name])).toEqual([
      ["playing_now", "Song 0"],
    ]);
    expect(sent[0]!.payload[0]!.listened_at).toBeUndefined();

    await advance(59_000); // 60 s played
    emit(track(0), "paused");
    await advance(500_000);
    emit(track(0), "playing");
    await advance(40_000); // 100 s: exactly half
    expect(listens()).toEqual([]);
    await advance(1);
    expect(listens()).toHaveLength(1);
    const [listen] = listens()[0]!.payload;
    expect(listens()[0]!.type).toBe("single");
    // When the play started, not when it was submitted.
    expect(listen!.listened_at).toBe(Math.floor((T0 + 300) / 1000));
    expect(listen!.track_metadata.artist_name).toBe("Artist, Guest");
    expect(listen!.track_metadata.additional_info).toMatchObject({
      duration_ms: 200_000,
      isrc: "USXXX0000001",
      tracknumber: 1,
      media_player: "wv",
      submission_client: "wv",
      artist_names: ["Artist", "Guest"],
    });
    expect(listen!.track_metadata.additional_info.submission_client_version).toBeString();

    // Once per play.
    await advance(100_000);
    emit(track(0), "stopped");
    expect(listens()).toHaveLength(1);
  });

  test("seeking doesn't count as playing", async () => {
    await service();
    emit(track(0), "playing", 0);
    await advance(10_000);
    emit(track(0), "playing", 150_000); // seek forward
    await advance(80_000);
    expect(listens()).toEqual([]);
    await advance(10_001);
    expect(listens()).toHaveLength(1);
  });

  test("4 minutes is enough for a long track; under 30 s never counts", async () => {
    await service();
    emit(track(0, 3_600_000), "playing");
    await advance(239_999);
    expect(listens()).toEqual([]);
    await advance(1);
    expect(listens()).toHaveLength(1);

    emit(track(1, 29_000), "playing");
    await advance(29_000);
    emit(track(2), "stopped");
    expect(listens()).toHaveLength(1);
  });

  test("repeat one starting over is a new play", async () => {
    await service();
    emit(track(0), "playing", 0);
    await advance(199_500);
    expect(listens()).toHaveLength(1);
    const restart = Date.now();
    emit(track(0), "playing", 200); // started over
    await advance(100_001);
    expect(listens()).toHaveLength(2);
    expect(listens()[1]!.payload[0]!.listened_at).toBe(Math.floor(restart / 1000));
  });

  test("a track restored paused at start counts from when it plays", async () => {
    emit(track(0), "paused", 120_000);
    await service();
    await advance(1_000_000);
    emit(track(0), "playing");
    const started = Date.now();
    await advance(100_001);
    expect(listens()).toHaveLength(1);
    expect(listens()[0]!.payload[0]!.listened_at).toBe(Math.floor(started / 1000));
  });
});

describe("ListenBrainzService: where it played", () => {
  test("the service and link follow the source the track played from, not just what it is linked to", async () => {
    const base = { kind: "track", method: "exact", confidence: 1 } as const;
    upsertLink(
      db,
      { ...base, trackId: ids[0]!, provider: "spotify", externalId: "4uLU6hMCjMI75M1A2tKUQC" },
      0,
    );
    upsertLink(
      db,
      { ...base, trackId: ids[0]!, provider: "ytmusic", externalId: "dQw4w9WgXcQ" },
      0,
    );
    await service();
    const as = async (source: TrackInfo["source"]) => {
      emit({ ...track(0), source }, "playing", 0);
      await advance(1000);
      const info = sent.at(-1)!.payload[0]!.track_metadata.additional_info;
      emit(null, "stopped", 0);
      await advance(1000);
      return info;
    };

    expect(await as("spotify")).toMatchObject({
      music_service: "spotify.com",
      origin_url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
      spotify_id: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
    });
    expect(await as("ytmusic")).toMatchObject({
      music_service: "music.youtube.com",
      origin_url: "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    });
    const local = await as("local");
    expect(local.music_service).toBeUndefined();
    expect(local.origin_url).toBeUndefined();
  });
});

describe("ListenBrainzService: delivery", () => {
  test("offline: listens queue in the DB, then go out oldest first in one import", async () => {
    respond = () => {
      throw new TypeError("fetch failed");
    };
    await service();
    for (let i = 0; i < 3; i++) {
      emit(track(i), "playing", 0);
      await advance(100_001);
    }
    expect(countQueuedListens(db)).toBe(3);
    expect(logs.filter((l) => l.startsWith("ListenBrainz unreachable"))).toHaveLength(1);

    sent = [];
    respond = () => Response.json({ status: "ok" });
    await advance(10 * 60_000);
    expect(sent.map((s) => s.type)).toEqual(["import"]);
    expect(sent[0]!.payload.map((l) => l.track_metadata.track_name)).toEqual([
      "Song 0",
      "Song 1",
      "Song 2",
    ]);
    expect(countQueuedListens(db)).toBe(0);
  });

  test("a refused batch loses only the listen refused on its own", async () => {
    respond = () => {
      throw new TypeError("fetch failed");
    };
    await service();
    for (let i = 0; i < 3; i++) {
      emit(track(i), "playing", 0);
      await advance(100_001);
    }
    expect(countQueuedListens(db)).toBe(3);

    sent = [];
    respond = (_url, body) =>
      body?.payload.some((l) => l.track_metadata.track_name === "Song 1")
        ? new Response("bad listen", { status: 400 })
        : Response.json({ status: "ok" });
    await advance(10 * 60_000);
    const accepted = sent.filter(
      (s) => !s.payload.some((l) => l.track_metadata.track_name === "Song 1"),
    );
    expect(accepted.flatMap((s) => s.payload.map((l) => l.track_metadata.track_name))).toEqual([
      "Song 0",
      "Song 2",
    ]);
    expect(logs.filter((l) => l === "ListenBrainz refused a listen; dropped")).toHaveLength(1);
    expect(countQueuedListens(db)).toBe(0);
  });

  test("429: nothing goes out before the reset, then the queue is sent", async () => {
    let limited = true;
    respond = () =>
      limited
        ? new Response("slow down", { status: 429, headers: { "X-RateLimit-Reset-In": "5" } })
        : Response.json({ status: "ok" });
    await service();
    emit(track(0), "playing", 0);
    await advance(100_001);
    expect(countQueuedListens(db)).toBe(1);
    limited = false;
    sent = [];
    // The next listen waits behind the queue.
    emit(track(1), "playing", 0);
    await advance(1000);
    expect(sent.filter((s) => s.type !== "playing_now")).toEqual([]);
    await advance(100_000);
    expect(countQueuedListens(db)).toBe(0);
    expect(listens().flatMap((s) => s.payload.map((l) => l.track_metadata.track_name))).toEqual([
      "Song 0",
      "Song 1",
    ]);
  });

  test("other 4xx drops the listen; 401 stops until a new token", async () => {
    respond = () => new Response("bad", { status: 400 });
    await service();
    emit(track(0), "playing", 0);
    await advance(100_001);
    expect(countQueuedListens(db)).toBe(0);
    expect(logs).toContain("ListenBrainz refused a listen; dropped");

    respond = () => new Response("no", { status: 401 });
    emit(track(1), "playing", 0);
    await advance(100_001);
    const before = sent.length;
    emit(track(2), "playing", 0);
    await advance(200_000);
    expect(sent.length).toBe(before);
    expect(countQueuedListens(db)).toBe(1);

    respond = (url) =>
      url.endsWith("/1/validate-token")
        ? Response.json({ code: 200, valid: true, user_name: "someone" })
        : Response.json({ status: "ok" });
    expect(await svc.setToken("tok-new")).toEqual({ user: "someone" });
    await settle();
    expect(countQueuedListens(db)).toBe(0);
    expect(sent.at(-1)!.type).toBe("import");
    expect(logs.join("\n")).not.toContain(TOKEN);
  });
});

describe("ListenBrainzService.setToken", () => {
  test("an invalid token throws INVALID_PARAMS and isn't stored", async () => {
    secrets.clear();
    await service();
    respond = () => Response.json({ code: 200, valid: false, message: "Token invalid." });
    const e1 = await svc.setToken("nope").catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(RpcError);
    expect((e1 as RpcError).code).toBe(RpcCode.INVALID_PARAMS);
    respond = () => new Response("unauthorized", { status: 401 });
    const e2 = await svc.setToken("nope").catch((e: unknown) => e);
    expect((e2 as RpcError).code).toBe(RpcCode.INVALID_PARAMS);
    expect(secrets.size).toBe(0);
  });

  test("a network failure is PROVIDER_ERROR; empty deletes", async () => {
    await service();
    respond = () => {
      throw new TypeError("fetch failed");
    };
    const e = await svc.setToken("tok-2").catch((x: unknown) => x);
    expect((e as RpcError).code).toBe(RpcCode.PROVIDER_ERROR);
    expect(secrets.get(LISTENBRAINZ_TOKEN_SECRET)).toBe(TOKEN);

    expect(await svc.setToken("  ")).toBeNull();
    expect(secrets.size).toBe(0);
    emit(track(0), "playing", 0);
    await advance(200_000);
    expect(sent).toEqual([]);
  });
});
