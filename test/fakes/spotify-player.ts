/**
 * A fake Spotify account for the Web API player endpoints, behaving as Spotify documents (and as it is known to behave
 * where the docs are silent): devices, a clock-driven position, Spotify's autoplay after the last requested track,
 * `GET /me/player` lagging what the device does, 204 when nothing plays, PREMIUM_REQUIRED for free accounts,
 * "Restriction violated" for pausing what is paused, 429 with Retry-After, and the user taking over from a phone.
 * Plug `fetch` into the real Web API client (`playerApi`) so the whole stack is under test.
 */
import type { FetchLike } from "../../src/core/net/http.ts";
import type { Clock } from "../../src/core/net/ratelimit.ts";
import type { EngineTimers } from "../../src/daemon/engine/spotify-connect.ts";
import type { SpotifyPlayerApi } from "../../src/daemon/engine/spotify.ts";
import { createSpotifyApiClient } from "../../src/providers/spotify-api/client.ts";
import { createSpotifyPlayer } from "../../src/providers/spotify-api/player.ts";

/** Fake time for the engine, the client and the fake: timers fire in order as `advance` moves the clock. */
export class FakeTime {
  t: number;
  #seq = 0;
  #timers = new Map<number, { at: number; fn: () => void }>();

  constructor(start = Date.UTC(2026, 11, 1)) {
    this.t = start;
  }

  now = (): number => this.t;

  readonly timers: EngineTimers = {
    setTimeout: (fn, ms) => {
      const id = ++this.#seq;
      this.#timers.set(id, { at: this.t + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (h) => {
      this.#timers.delete(h as number);
    },
  };

  readonly clock: Clock = {
    now: this.now,
    sleep: (ms) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.timers.setTimeout(resolve, ms);
      return promise;
    },
  };

  /** Lets every pending promise chain run (fetches here resolve without real I/O). */
  async flush(): Promise<void> {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  }

  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    await this.flush();
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.#timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.#timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
      await this.flush();
    }
    this.t = end;
    await this.flush();
  }
}

export interface FakeDeviceInit {
  id: string;
  name: string;
  type?: string;
  restricted?: boolean;
  /** Null: no remote volume. */
  volume?: number | null;
}

interface Device extends Required<FakeDeviceInit> {
  online: boolean;
}

/** What the account plays: one snapshot of it. */
interface Playback {
  deviceId: string;
  /** The URIs the last `play` asked for; after the last one Spotify's autoplay takes over. */
  queue: string[];
  index: number;
  /** The track Spotify plays (another release when relinked). */
  uri: string;
  linkedFrom: string | null;
  type: "track" | "episode" | "ad";
  playing: boolean;
  /** Progress at `at`. */
  base: number;
  at: number;
}

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: unknown;
}

export const TRACK_MS = 180_000;
const DEFAULT_DEVICES: FakeDeviceInit[] = [
  { id: "dev-desktop", name: "Desktop", type: "Computer", volume: 60 },
  { id: "dev-phone", name: "Pixel", type: "Smartphone", volume: 40 },
];

export interface FakeSpotifyOptions {
  now: () => number;
  devices?: FakeDeviceInit[];
  premium?: boolean;
  /** How long `GET /me/player` takes to show what changed. */
  lagMs?: number;
  /** Track lengths by URI (default `TRACK_MS`). */
  durations?: Record<string, number>;
  /** What Spotify's autoplay plays after the last requested track; empty: it stops. */
  autoplay?: string[];
}

const TRACK_URI_RE = /^spotify:(track|episode):[0-9A-Za-z]{22}$/;

export class FakeSpotify {
  readonly now: () => number;
  premium: boolean;
  lagMs: number;
  durations: Record<string, number>;
  autoplay: string[];
  /** Requested URI → the one Spotify plays instead (`linked_from`). */
  relink: Record<string, string> = {};
  /** Tracks the device refuses: `play` is accepted, nothing plays. */
  unplayable = new Set<string>();
  /** The network is down: every request throws. */
  down = false;
  /** `progress_ms` is off by ± this much, alternating (network delay, the device's own rounding). */
  jitterMs = 0;
  #polls = 0;
  readonly calls: Recorded[] = [];
  readonly devices = new Map<string, Device>();
  #history: { t: number; pb: Playback | null }[] = [{ t: Number.NEGATIVE_INFINITY, pb: null }];
  #failures: { status: number; retryAfterS?: number; body: unknown }[] = [];

  constructor(opts: FakeSpotifyOptions) {
    this.now = opts.now;
    this.premium = opts.premium ?? true;
    this.lagMs = opts.lagMs ?? 0;
    this.durations = opts.durations ?? {};
    this.autoplay = opts.autoplay ?? ["spotify:track:AUTOPLAYAUTOPLAYAUTOP1"];
    for (const d of opts.devices ?? DEFAULT_DEVICES) this.addDevice(d);
  }

  addDevice(d: FakeDeviceInit): void {
    this.devices.set(d.id, {
      type: "Computer",
      restricted: false,
      volume: 50,
      ...d,
      online: true,
    });
  }

  /** The device goes offline; what it played stops (nothing plays then). */
  disconnect(id: string): void {
    const dev = this.devices.get(id);
    if (dev) dev.online = false;
    const pb = this.truth();
    if (pb?.deviceId === id) this.#set(null);
  }

  /** The next `count` requests answer 429. */
  rateLimit(count: number, retryAfterS: number): void {
    for (let i = 0; i < count; i++) {
      this.#failures.push({
        status: 429,
        retryAfterS,
        body: { error: { status: 429, message: "API rate limit exceeded" } },
      });
    }
  }

  /** The next `count` requests fail with `status`. */
  fail(count: number, status: number): void {
    for (let i = 0; i < count; i++) {
      this.#failures.push({ status, body: { error: { status, message: "Server error." } } });
    }
  }

  /** What the device really does now (without the API's lag). */
  truth(): {
    deviceId: string;
    uri: string;
    playing: boolean;
    progressMs: number;
    type: Playback["type"];
  } | null {
    const pb = this.#at(this.now());
    return (
      pb && {
        deviceId: pb.deviceId,
        uri: pb.uri,
        playing: pb.playing,
        progressMs: pb.base,
        type: pb.type,
      }
    );
  }

  /** The user, on the device or a phone. */
  readonly user = {
    pause: () => this.#mutate((pb) => pb && { ...pb, playing: false }),
    resume: () => this.#mutate((pb) => pb && { ...pb, playing: true }),
    seek: (ms: number) => this.#mutate((pb) => pb && { ...pb, base: ms }),
    volume: (deviceId: string, percent: number) => {
      const d = this.devices.get(deviceId);
      if (d) d.volume = percent;
    },
    /** Starts another track (or episode) somewhere, as from the phone's app. */
    play: (uri: string, deviceId: string) =>
      this.#set({
        deviceId,
        queue: [uri],
        index: 0,
        uri,
        linkedFrom: null,
        type: uri.startsWith("spotify:episode:") ? "episode" : "track",
        playing: true,
        base: 0,
        at: this.now(),
      }),
    /** An ad plays (free accounts). */
    ad: () => this.#mutate((pb) => pb && { ...pb, type: "ad", base: 0, at: this.now() }),
  };

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1\//, "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.calls.push({
      method,
      path,
      query: Object.fromEntries(url.searchParams),
      ...(body !== undefined && { body }),
    });
    if (this.down) throw new TypeError("fetch failed");
    const failure = this.#failures.shift();
    if (failure) {
      return json(
        failure.body,
        failure.status,
        failure.retryAfterS !== undefined ? { "retry-after": String(failure.retryAfterS) } : {},
      );
    }
    return this.#route(method, path, url.searchParams, body);
  };

  /** Requests to `path` (e.g. `me/player/play`) so far. */
  requests(method: string, path: string): Recorded[] {
    return this.calls.filter((c) => c.method === method && c.path === path);
  }

  #route(method: string, path: string, q: URLSearchParams, body: unknown): Response {
    if (method === "GET" && path === "me/player/devices") {
      return json({
        devices: [...this.devices.values()].filter((d) => d.online).map((d) => this.#deviceJson(d)),
      });
    }
    if (method === "GET" && path === "me/player") {
      const pb = this.#at(this.now() - this.lagMs, this.now());
      if (!pb) return new Response(null, { status: 204 });
      const dev = this.devices.get(pb.deviceId);
      return json({
        device: dev ? this.#deviceJson(dev) : null,
        shuffle_state: false,
        repeat_state: "off",
        timestamp: pb.at,
        context: null,
        progress_ms:
          pb.type === "ad"
            ? null
            : Math.max(0, pb.base + (this.#polls++ % 2 ? this.jitterMs : -this.jitterMs)),
        is_playing: pb.playing,
        currently_playing_type: pb.type,
        item:
          pb.type === "ad"
            ? null
            : {
                type: pb.type,
                uri: pb.uri,
                id: pb.uri.split(":")[2],
                name: "Some track",
                duration_ms: this.#duration(pb.uri),
                ...(pb.linkedFrom && { linked_from: { type: "track", uri: pb.linkedFrom } }),
              },
        actions: { disallows: { resuming: pb.playing } },
      });
    }
    if (method !== "PUT") return error(404, "Service not found");

    // Player commands.
    if (!this.premium)
      return error(403, "Player command failed: Premium required", "PREMIUM_REQUIRED");
    const deviceId = q.get("device_id");
    const dev = deviceId === null ? undefined : this.devices.get(deviceId);
    if (deviceId !== null && !dev?.online) return error(404, "Device not found");
    if (dev?.restricted)
      return error(403, "Player command failed: Restriction violated", "UNKNOWN");
    const pb = this.#at(this.now());
    const target = deviceId ?? pb?.deviceId;
    if (!target)
      return error(404, "Player command failed: No active device found", "NO_ACTIVE_DEVICE");
    const onTarget = pb !== null && pb.deviceId === target;

    switch (path) {
      case "me/player/play": {
        const play = playBody(body);
        if (play) {
          const bad = play.uris.find((u) => !TRACK_URI_RE.test(u));
          if (bad) return error(400, `Invalid track uri: ${bad}`);
          this.#set(this.#roll(this.#start(target, play.uris, play.positionMs), this.now()));
          return noContent();
        }
        // Resume.
        if (!pb)
          return error(404, "Player command failed: No active device found", "NO_ACTIVE_DEVICE");
        if (pb.playing && onTarget)
          return error(403, "Player command failed: Restriction violated", "UNKNOWN");
        this.#set({ ...pb, playing: true, deviceId: target });
        return noContent();
      }
      case "me/player/pause":
        if (!onTarget)
          return error(404, "Player command failed: No active device found", "NO_ACTIVE_DEVICE");
        if (!pb.playing)
          return error(403, "Player command failed: Restriction violated", "UNKNOWN");
        this.#set({ ...pb, playing: false });
        return noContent();
      case "me/player/seek": {
        if (!onTarget)
          return error(404, "Player command failed: No active device found", "NO_ACTIVE_DEVICE");
        const ms = Number(q.get("position_ms"));
        if (!Number.isFinite(ms) || ms < 0) return error(400, "Missing or invalid position_ms");
        this.#set(this.#roll({ ...pb, base: ms }, this.now()));
        return noContent();
      }
      case "me/player/volume": {
        const v = Number(q.get("volume_percent"));
        if (!Number.isInteger(v) || v < 0 || v > 100) return error(400, "Invalid volume_percent");
        const d = this.devices.get(target);
        if (!d || d.volume === null)
          return error(403, "Cannot control device volume", "VOLUME_CONTROL_DISALLOW");
        d.volume = v;
        return noContent();
      }
      default:
        return error(404, "Service not found");
    }
  }

  #deviceJson(d: Device): unknown {
    const active = this.truth()?.deviceId === d.id;
    return {
      id: d.id,
      is_active: active,
      is_private_session: false,
      is_restricted: d.restricted,
      name: d.name,
      type: d.type,
      volume_percent: d.volume,
      supports_volume: d.volume !== null,
    };
  }

  #duration(uri: string): number {
    return this.durations[uri] ?? TRACK_MS;
  }

  /** Playback of the first of `uris`; an unplayable track plays nothing. */
  #start(deviceId: string, uris: string[], positionMs: number): Playback | null {
    const requested = uris[0];
    if (requested === undefined || this.unplayable.has(requested)) return null;
    const relinked = this.relink[requested];
    return {
      deviceId,
      queue: uris,
      index: 0,
      uri: relinked ?? requested,
      linkedFrom: relinked ? requested : null,
      type: requested.startsWith("spotify:episode:") ? "episode" : "track",
      playing: true,
      base: positionMs,
      at: this.now(),
    };
  }

  /**
   * `pb` moved on to time `t` (and its progress counted to then): tracks end, the next requested one or autoplay
   * follows, or playback stops at the start of the last track.
   */
  #roll(pb: Playback | null, t: number): Playback | null {
    let cur = pb;
    while (cur?.playing) {
      const dur = cur.type === "ad" ? 30_000 : this.#duration(cur.uri);
      const endAt = cur.at + (dur - cur.base);
      if (endAt > t) return { ...cur, base: cur.base + (t - cur.at), at: t };
      const next = cur.index + 1;
      if (next < cur.queue.length) {
        cur = {
          ...cur,
          index: next,
          uri: cur.queue[next]!,
          linkedFrom: null,
          type: "track",
          base: 0,
          at: endAt,
        };
      } else if (this.autoplay.length > 0 && !this.autoplay.includes(cur.uri)) {
        const uri = this.autoplay[0]!;
        cur = {
          ...cur,
          queue: this.autoplay,
          index: 0,
          uri,
          linkedFrom: null,
          type: "track",
          base: 0,
          at: endAt,
        };
      } else {
        // The device stops with the last track loaded at its start.
        cur = { ...cur, playing: false, base: 0, at: endAt };
      }
    }
    return cur && { ...cur, at: t };
  }

  /**
   * The playback as of the changes up to `t`, moved on to `to`. `GET /me/player` sees changes `lagMs` late but
   * extrapolates what it knows to now, as Spotify's servers do until the device reports back.
   */
  #at(t: number, to = t): Playback | null {
    let snap = this.#history[0]!;
    for (const h of this.#history) if (h.t <= t) snap = h;
    return snap.pb && this.#roll(snap.pb, to);
  }

  #set(pb: Playback | null): void {
    const now = this.now();
    this.#history = this.#history.filter((h) => h.t < now);
    this.#history.push({ t: now, pb });
    // Keep the newest snapshot the lagging view can still need.
    const horizon = now - this.lagMs - 1;
    const keepFrom = this.#history.findLastIndex((h) => h.t <= horizon);
    if (keepFrom > 0) this.#history = this.#history.slice(keepFrom);
  }

  #mutate(fn: (pb: Playback | null) => Playback | null): void {
    this.#set(fn(this.#at(this.now())));
  }
}

function playBody(body: unknown): { uris: string[]; positionMs: number } | null {
  if (typeof body !== "object" || body === null || !("uris" in body) || !Array.isArray(body.uris))
    return null;
  const positionMs =
    "position_ms" in body && typeof body.position_ms === "number" ? body.position_ms : 0;
  return { uris: body.uris.map(String), positionMs };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function error(status: number, message: string, reason?: string): Response {
  return json({ error: { status, message, ...(reason !== undefined && { reason }) } }, status);
}

function noContent(): Response {
  return new Response(null, { status: 204 });
}

/** The real Web API client and player endpoints talking to `fake`, without pacing and with a token that lasts. */
export function playerApi(fake: FakeSpotify, clock: Clock): SpotifyPlayerApi {
  const client = createSpotifyApiClient({
    tokens: {
      clientId: "fake-client-id",
      accessToken: "access-0",
      refreshToken: "refresh-0",
      expiresAt: clock.now() + 365 * 24 * 3_600_000,
      issuedAt: clock.now(),
      scope: "user-read-playback-state user-modify-playback-state",
    },
    onTokens: () => {},
    fetch: fake.fetch,
    clock,
    playerRateLimit: { requests: 1000, windowMs: 1, jitterMs: 0 },
  });
  return createSpotifyPlayer(client);
}
