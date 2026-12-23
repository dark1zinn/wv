import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "../../src/core/config/load.ts";
import type { Config } from "../../src/core/config/schema.ts";
import { nullLogger } from "../../src/core/log.ts";
import { PROTOCOL, VERSION } from "../../src/core/version.ts";
import { type Handler, type Handlers, RpcServer } from "../../src/daemon/server.ts";
import { RpcCode, RpcError } from "../../src/ipc/errors.ts";
import type {
  DiscordView,
  EngineKind,
  GroupSyncView,
  LoginView,
  Notifications,
  PlanSideView,
  PlayerSnapshot,
  ProviderView,
  PlayerStatus,
  QueueView,
  RepeatMode,
  SearchHitView,
  SpotifySourceView,
  TrackInfo,
} from "../../src/ipc/protocol.ts";
import {
  type BrowserName,
  type Method,
  ParamSchemas,
  type ParsedParams,
} from "../../src/ipc/schema.ts";
import { fuzzy } from "../../src/tui/text.ts";
import {
  createLibrary,
  FIXTURE_NOW,
  type FixtureLibrary,
  type FixtureTrack,
  lyricsFor,
  matchCandidatesFor,
  MUSIC_ROOT,
} from "../fixtures/tui/library.ts";

/**
 * A fake wvd for TUI tests: the real RpcServer (framing, validation, handshake) on a temp socket, with in-memory
 * player/queue state over the fixture library. Reads answer from the fixture; player and queue mutations change
 * `state` and broadcast the same notifications the daemon does. Tests script it through `state`, `emit()` and
 * `calls`. Methods the TUI doesn't use answer METHOD_NOT_FOUND ("not in the fake").
 */

export interface FakeState {
  lib: FixtureLibrary;
  status: PlayerStatus;
  positionMs: number;
  /** Epoch ms positionMs was sampled at; clients interpolate while playing. */
  sampledAt: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  /** Track ids in queue order and the current index (-1: none). */
  queue: number[];
  index: number;
  undo: { queue: number[]; index: number }[];
  redo: { queue: number[]; index: number }[];
  autoplay: { enabled: boolean; source: string | null; items: number[] };
  config: Config;
  ui: Map<string, unknown>;
  lyricOffsets: Map<number, number>;
  /** Logins started with providers.login.begin, by login id. */
  logins: Map<string, { view: LoginView; polls: number }>;
  /** Polls a login stays `pending` before it ends with `loginResult`. */
  loginPolls: number;
  loginResult: "done" | "failed";
  /** Browsers an import finds: `preferred` is tried unasked, `loggedIn` has the login; null imports from no one in particular. */
  loginBrowsers: {
    preferred: BrowserName | null;
    found: BrowserName[];
    loggedIn: BrowserName;
  } | null;
  /** config.set answers `restart: true` for these keys. */
  restartKeys: string[];
  /** Methods that fail with this message (scripted errors). */
  failures: Map<Method, string>;
  /** Discord presence: private mode (kept by the daemon, not config) and whether Discord answers on its socket. */
  discord: { private: boolean; running: boolean };
  /** What plays the current track; Spotify engines have no codec or bitrate. */
  engine: EngineKind;
  /** `network.status`: whether wvd reaches the internet (`setOnline` changes it and notifies). */
  online: boolean;
  /**
   * `spotify.devices`: why Spotify can't play and the account's devices (`enabled` and `engine` come from config;
   * `selected` is the configured device, else the active one).
   */
  spotify: {
    problem: string | null;
    devices: Omit<SpotifySourceView["devices"][number], "selected">[];
  };
  /** Delay (ms) before `library.search` answers, per call: tests reorder replies to check stale ones are dropped. */
  searchDelay?: (p: ParsedParams<"library.search">) => number;
}

export interface FakeCall {
  method: Method;
  params: unknown;
}

export interface FakeDaemon {
  readonly socket: string;
  readonly state: FakeState;
  /** Every request in arrival order (system.hello included). */
  readonly calls: FakeCall[];
  /** Calls that change state (anything but the read methods). */
  mutations(): FakeCall[];
  /** Broadcast a notification to subscribed clients. */
  emit<T extends keyof Notifications>(topic: T, data: Notifications[T]): void;
  /** Broadcast `player.state` with the current state (after a test changed `state`). */
  emitPlayer(): void;
  /** What `discord.status` answers now (`discord.enabled` from config, the rest from `state.discord`). */
  discordView(): DiscordView;
  /** Songs from YouTube start or stop failing; broadcast `network.changed` like the daemon. */
  setYoutubeFailing(failing: boolean): void;
  /** Go offline or back online and broadcast `network.changed` like the daemon. */
  setOnline(online: boolean): void;
  /** Change a provider's auth state and broadcast `auth.changed` like the daemon. */
  setProvider(id: ProviderView["id"], patch: Partial<ProviderView>): ProviderView;
  snapshot(): PlayerSnapshot;
  queueView(): QueueView;
  readonly connections: number;
  close(): void;
}

/** Methods that only read: the TUI may call these freely without "touching" the daemon. */
export const READ_METHODS: Partial<Record<Method, true>> = {
  "system.hello": true,
  "events.subscribe": true,
  "player.state": true,
  "queue.list": true,
  "library.search": true,
  "library.stats": true,
  "library.tracks": true,
  "library.albums": true,
  "library.artists": true,
  "art.get": true,
  "lyrics.get": true,
  "match.candidates": true,
  "config.get": true,
  "ui.get": true,
  "providers.list": true,
  "playlists.list": true,
  "playlists.get": true,
  "sync.issues": true,
  "downloads.list": true,
  "discord.status": true,
  "spotify.devices": true,
  "network.status": true,
};

export interface FakeDaemonOptions {
  /** Socket path; default a fresh temp dir (removed on close). */
  socket?: string;
  /** Adjust the seeded state before the server listens. */
  seed?: (s: FakeState) => void;
}

/** Seed: the first album queued, its second track loaded and paused at 1:03, autoplay suggestions ready. */
export function createFakeState(): FakeState {
  const lib = createLibrary();
  const queue = lib.tracks.filter((t) => t.albumId === 1).map((t) => t.id);
  return {
    lib,
    status: "paused",
    positionMs: 63_000,
    sampledAt: FIXTURE_NOW,
    volume: 70,
    muted: false,
    shuffle: false,
    repeat: "all",
    queue,
    index: 1,
    undo: [],
    redo: [],
    autoplay: {
      enabled: true,
      source: "YT Music radio",
      items: lib.tracks.filter((t) => t.albumId === 5).map((t) => t.id),
    },
    config: structuredClone(defaultConfig),
    ui: new Map(),
    lyricOffsets: new Map(),
    logins: new Map(),
    loginPolls: 1,
    loginResult: "done",
    loginBrowsers: null,
    restartKeys: [],
    failures: new Map(),
    discord: { private: false, running: false },
    engine: "mpv",
    online: true,
    spotify: { problem: null, devices: [] },
  };
}

/** The wire shape: fixture extras (album id, track number) stay out of TrackInfo. */
function info({ albumId: _a, no: _n, instrumental: _i, ...t }: FixtureTrack): TrackInfo {
  return t;
}

const notFound = (what: string) => new RpcError(RpcCode.NOT_FOUND, `${what} not found`);

const ART_FIXTURE = join(import.meta.dir, "../fixtures/art/cover.png");
const ART_FIXTURE_PX = 64;

export async function startFakeDaemon(opts: FakeDaemonOptions = {}): Promise<FakeDaemon> {
  const dir = opts.socket ? null : mkdtempSync(join(tmpdir(), "wv-fake-"));
  const socket = opts.socket ?? join(dir!, "wvd.sock");
  const s = createFakeState();
  opts.seed?.(s);
  const calls: FakeCall[] = [];
  let artDir: string | null = null;

  const track = (id: number): FixtureTrack => {
    const t = s.lib.tracks[id - 1];
    if (!t) throw notFound(`track ${id}`);
    return t;
  };
  const current = () => (s.index >= 0 ? track(s.queue[s.index]!) : null);
  const position = () =>
    s.status === "playing" ? s.positionMs + (Date.now() - s.sampledAt) : s.positionMs;
  const snapshot = (): PlayerSnapshot => {
    const t = current();
    return {
      status: s.status,
      track: t && info(t),
      positionMs: Math.round(position()),
      durationMs: t?.durationMs ?? null,
      volume: s.volume,
      muted: s.muted,
      shuffle: s.shuffle,
      repeat: s.repeat,
      index: s.index,
      queueLength: s.queue.length,
      engine: s.engine,
      sampledAt: s.status === "playing" ? Date.now() : s.sampledAt,
      stream: !t
        ? null
        : s.engine === "mpv"
          ? { codec: "opus", bitrateKbps: t.local ? 160 : 128 }
          : { codec: null, bitrateKbps: null },
    };
  };
  const queueView = (): QueueView => ({
    index: s.index,
    items: s.queue.map((id, index) => ({ index, track: info(track(id)) })),
    canUndo: s.undo.length > 0,
    canRedo: s.redo.length > 0,
    autoplay: {
      enabled: s.autoplay.enabled,
      source: s.autoplay.items.length ? s.autoplay.source : null,
      items: s.autoplay.items.map((id, index) => ({ index, track: info(track(id)) })),
    },
  });
  const emit = <T extends keyof Notifications>(topic: T, data: Notifications[T]) =>
    server.broadcast(topic, data);
  const emitPlayer = () => emit("player.state", snapshot());
  const seekTo = (ms: number) => {
    s.positionMs = Math.max(0, ms);
    s.sampledAt = Date.now();
  };
  /** Move the cursor; emits track.changed + player.state like the daemon. */
  const go = (index: number, status: PlayerStatus = "playing") => {
    s.index = index;
    s.status = index < 0 ? "stopped" : status;
    seekTo(0);
    const t = current();
    emit("track.changed", { track: t && info(t), index: s.index });
    emitPlayer();
    return snapshot();
  };
  const pushUndo = () => {
    s.undo.push({ queue: [...s.queue], index: s.index });
    if (s.undo.length > 50) s.undo.shift();
    s.redo = [];
  };
  const queueChanged = () => {
    emit("queue.changed", { length: s.queue.length, index: s.index });
    return queueView();
  };
  const discordView = (): DiscordView => {
    const { enabled } = s.config.discord;
    const state = !enabled
      ? "off"
      : s.discord.private
        ? "private"
        : s.discord.running
          ? "connected"
          : "searching";
    const t = current();
    const shown = state === "connected" && t && s.status === "playing";
    return {
      enabled,
      private: s.discord.private,
      state,
      activity: shown ? { details: t.title, state: t.artists.join(", ") } : null,
    };
  };
  /** Change a provider's auth state and broadcast `auth.changed` like the daemon. */
  const setProvider = (id: ProviderView["id"], patch: Partial<ProviderView>): ProviderView => {
    const p = s.lib.providers.find((x) => x.id === id);
    if (!p) throw notFound(`provider ${id}`);
    Object.assign(p, patch);
    emit("auth.changed", p);
    return p;
  };

  type Target = NonNullable<ParsedParams<"queue.add">["target"]>;
  const expand = (target: Target): number[] => {
    if ("ref" in target) {
      // The fake's own search refs stand for catalog tracks (a live session plays the studio track).
      const m = /^ytmusic:(track:live|album:deluxe)(\d+)$/.exec(target.ref);
      if (!m) throw new RpcError(RpcCode.PROVIDER_ERROR, "provider refs aren't in the fake");
      const n = Number(m[2]);
      return m[1] === "track:live"
        ? [track(n).id]
        : s.lib.tracks.filter((t) => t.albumId === n).map((t) => t.id);
    }
    if ("playlist" in target) {
      const p = s.lib.playlists.find((x) => x.view.id === target.playlist);
      if (!p) throw notFound(`playlist ${target.playlist}`);
      return [...p.trackIds];
    }
    if ("group" in target) {
      const g = s.lib.groups.find((x) => x.id === target.group);
      if (!g) throw notFound(`group ${target.group}`);
      const ids = g.members.flatMap(
        (m) => s.lib.playlists.find((p) => p.view.id === m.id)?.trackIds ?? [],
      );
      return [...new Set(ids)];
    }
    if ("liked" in target)
      return s.lib.tracks
        .filter((t) => (target.service ? t.liked.includes(target.service) : t.liked.length > 0))
        .map((t) => t.id);
    if (target.kind === "track") return [track(target.id).id];
    const ids = s.lib.tracks
      .filter((t) => t.albumId === target.id) // Fixture artists share their album's id.
      .map((t) => t.id);
    if (!ids.length) throw notFound(`${target.kind} ${target.id}`);
    return ids;
  };
  const page = <T>(items: T[], offset = 0, limit = 100) => ({
    items: items.slice(offset, offset + limit),
    total: items.length,
  });

  const impl: { [M in Method]?: Handler<M> } = {
    "system.hello": () => ({
      daemonVersion: VERSION,
      protocol: PROTOCOL,
      pid: process.pid,
      capabilities: [
        "player",
        "queue",
        "library.local",
        "events",
        "playlists",
        "downloads",
        "lyrics",
        "config",
      ],
    }),
    "system.shutdown": () => ({ ok: true }),
    "events.subscribe": (p, conn) => {
      for (const t of p.topics) conn.topics.add(t);
      return { topics: [...conn.topics] };
    },
    "player.state": () => snapshot(),
    "player.play": (p) => {
      const ids = p.trackIds ?? (p.target ? expand(p.target) : null);
      if (!ids) {
        if (s.index < 0) throw new RpcError(RpcCode.NOT_FOUND, "nothing to play");
        if (p.index !== undefined) return go(Math.min(p.index, s.queue.length - 1));
        s.sampledAt = Date.now();
        s.status = "playing";
        emitPlayer();
        return snapshot();
      }
      pushUndo();
      s.queue = [...ids];
      s.shuffle = p.shuffle ?? s.shuffle;
      queueChanged();
      const snap = go(Math.min(p.startIndex ?? 0, ids.length - 1));
      if (p.atMs) seekTo(p.atMs);
      return p.atMs ? snapshot() : snap;
    },
    "player.pause": () => {
      if (s.status === "playing") {
        seekTo(position());
        s.status = "paused";
      }
      emitPlayer();
      return snapshot();
    },
    "player.toggle": () => {
      if (s.index < 0) throw new RpcError(RpcCode.NOT_FOUND, "nothing to play");
      seekTo(position());
      s.status = s.status === "playing" ? "paused" : "playing";
      emitPlayer();
      return snapshot();
    },
    "player.stop": () => go(-1),
    "player.next": () => {
      if (s.index < 0) return snapshot();
      if (s.index + 1 < s.queue.length) return go(s.index + 1);
      if (s.repeat === "all") return go(0);
      if (s.autoplay.enabled && s.autoplay.items.length) {
        s.queue.push(...s.autoplay.items);
        s.autoplay.items = [];
        queueChanged();
        return go(s.index + 1);
      }
      return go(-1);
    },
    "player.prev": () => {
      if (s.index < 0) return snapshot();
      if (position() > 3000 || s.index === 0) {
        seekTo(0);
        emitPlayer();
        return snapshot();
      }
      return go(s.index - 1);
    },
    "player.seek": (p) => {
      const dur = current()?.durationMs ?? 0;
      const ms = "ms" in p ? p.ms : "deltaMs" in p ? position() + p.deltaMs : p.fraction * dur;
      seekTo(Math.min(ms, dur));
      emitPlayer();
      return snapshot();
    },
    "player.volume": (p) => {
      s.volume = Math.max(0, Math.min(100, "value" in p ? p.value : s.volume + p.delta));
      if ("delta" in p && p.delta > 0) s.muted = false;
      emitPlayer();
      return snapshot();
    },
    "player.mute": (p) => {
      s.muted = p.on ?? !s.muted;
      emitPlayer();
      return snapshot();
    },
    "player.shuffle": (p) => {
      s.shuffle = p.on ?? !s.shuffle;
      emitPlayer();
      return snapshot();
    },
    "player.repeat": (p) => {
      const cycle: Record<RepeatMode, RepeatMode> = { all: "one", one: "off", off: "all" };
      s.repeat = !p.mode || p.mode === "cycle" ? cycle[s.repeat] : p.mode;
      emitPlayer();
      return snapshot();
    },
    "queue.list": () => queueView(),
    "queue.add": (p) => {
      const ids = p.trackIds ?? (p.target ? expand(p.target) : []);
      if (!ids.length) throw new RpcError(RpcCode.INVALID_PARAMS, "give trackIds or target");
      pushUndo();
      const at =
        p.position === "end"
          ? s.queue.length
          : p.position === "next"
            ? s.index + 1
            : Math.min(p.position, s.queue.length);
      s.queue.splice(at, 0, ...ids);
      // Inserting at or before the playing item shifts it down.
      if (s.index >= at) s.index += ids.length;
      return queueChanged();
    },
    "queue.remove": (p) => {
      pushUndo();
      const drop = new Set(p.indices.filter((i) => i < s.queue.length && i !== s.index));
      const before = [...drop].filter((i) => i < s.index).length;
      s.queue = s.queue.filter((_, i) => !drop.has(i));
      if (s.index >= 0) s.index -= before;
      return queueChanged();
    },
    "queue.move": (p) => {
      if (p.from >= s.queue.length || p.to >= s.queue.length)
        throw new RpcError(RpcCode.INVALID_PARAMS, "index out of range");
      pushUndo();
      const cur = s.queue[s.index];
      const [id] = s.queue.splice(p.from, 1);
      s.queue.splice(p.to, 0, id!);
      // Follow the playing item, not its old position.
      if (cur !== undefined) s.index = p.from === s.index ? p.to : s.queue.indexOf(cur);
      return queueChanged();
    },
    "queue.clear": () => {
      pushUndo();
      const cur = s.queue[s.index];
      s.queue = cur === undefined ? [] : [cur];
      s.index = cur === undefined ? -1 : 0;
      return queueChanged();
    },
    "queue.undo": () => {
      const prev = s.undo.pop();
      if (prev) {
        s.redo.push({ queue: [...s.queue], index: s.index });
        ({ queue: s.queue, index: s.index } = prev);
      }
      return queueChanged();
    },
    "queue.redo": () => {
      const next = s.redo.pop();
      if (next) {
        s.undo.push({ queue: [...s.queue], index: s.index });
        ({ queue: s.queue, index: s.index } = next);
      }
      return queueChanged();
    },
    "library.search": async (p) => {
      const delay = s.searchDelay?.(p) ?? 0;
      if (delay > 0) await Bun.sleep(delay);
      const types = p.types ?? ["track", "album", "artist"];
      const hits: SearchHitView[] = [];
      // YouTube Music (only when asked for explicitly): invented live sessions and deluxe editions not in the catalog.
      if (p.providers?.includes("ytmusic")) {
        if (types.includes("track"))
          for (const t of s.lib.tracks) {
            const title = `${t.title} (Live Session)`;
            const score = fuzzy(p.q, `${title} ${t.artists.join(" ")}`);
            if (score > 0 && t.services.includes("ytmusic"))
              hits.push({
                kind: "track",
                source: "ytmusic",
                ref: `ytmusic:track:live${t.id}`,
                label: `${t.artists.join(", ")} — ${title}`,
                score: score - 1,
                track: {
                  title,
                  artists: t.artists,
                  album: null,
                  year: null,
                  durationMs: t.durationMs + 30_000,
                  source: "ytmusic",
                },
              });
          }
        if (types.includes("album"))
          for (const a of s.lib.albums) {
            const title = `${a.title} (Deluxe)`;
            const score = fuzzy(p.q, `${title} ${a.artist}`);
            if (score > 0)
              hits.push({
                kind: "album",
                source: "ytmusic",
                ref: `ytmusic:album:deluxe${a.id}`,
                label: `${a.artist} — ${title}`,
                score: score - 1,
              });
          }
      }
      if (p.providers && !p.providers.includes("local"))
        return { hits: hits.sort((a, b) => b.score - a.score).slice(0, p.limit) };
      if (types.includes("track"))
        for (const t of s.lib.tracks) {
          const score = fuzzy(p.q, `${t.title} ${t.artists.join(" ")} ${t.album}`);
          if (score > 0)
            hits.push({
              kind: "track",
              source: "local",
              id: t.id,
              label: `${t.title} — ${t.artists.join(", ")}`,
              score,
              track: {
                title: t.title,
                artists: t.artists,
                album: t.album,
                year: t.year,
                durationMs: t.durationMs,
                source: t.source,
              },
              info: info(t),
            });
        }
      if (types.includes("album"))
        for (const a of s.lib.albums) {
          const score = fuzzy(p.q, `${a.title} ${a.artist}`);
          if (score > 0)
            hits.push({
              kind: "album",
              source: "local",
              id: a.id,
              label: `${a.title} — ${a.artist}`,
              score,
            });
        }
      if (types.includes("artist"))
        for (const a of s.lib.artists) {
          const score = fuzzy(p.q, a.name);
          if (score > 0)
            hits.push({ kind: "artist", source: "local", id: a.id, label: a.name, score });
        }
      return { hits: hits.sort((a, b) => b.score - a.score).slice(0, p.limit) };
    },
    "library.stats": () => ({
      tracks: s.lib.tracks.length,
      albums: s.lib.albums.length,
      artists: s.lib.artists.length,
      files: s.lib.tracks.filter((t) => t.local).length,
      totalDurationMs: s.lib.tracks.reduce((n, t) => n + t.durationMs, 0),
      totalBytes: 0,
      root: MUSIC_ROOT,
      scanning: false,
    }),
    "library.tracks": (p) => {
      let list: FixtureTrack[];
      if (p.view === "liked")
        list = s.lib.tracks.filter((t) =>
          p.service ? t.liked.includes(p.service) : t.liked.length > 0,
        );
      else if (p.view === "local") list = s.lib.tracks.filter((t) => t.local);
      else list = s.lib.tracks.filter((t) => t.albumId === p.id);
      if ((p.view === "album" || p.view === "artist") && !list.length)
        throw notFound(`${p.view} ${p.id}`);
      const items = list.map((t, index) => ({
        index,
        track: info(t),
        // Newest like first: a stable fake timestamp per position.
        likedAt: p.view === "liked" ? FIXTURE_NOW - index * 86_400_000 : null,
      }));
      return page(items, p.offset, p.limit);
    },
    "library.albums": (p) => page(s.lib.albums, p.offset, p.limit),
    "library.artists": (p) => page(s.lib.artists, p.offset, p.limit),
    "library.like": (p) => {
      const ids =
        p.trackIds ??
        (p.current ? [current()?.id ?? 0] : p.target && "id" in p.target ? [p.target.id] : []);
      for (const id of ids) {
        const t = track(id);
        t.liked = p.on ? [...t.services] : [];
      }
      return {
        trackIds: ids,
        on: p.on,
        services: (["spotify", "ytmusic"] as const).map((service) => ({
          service,
          ok: true,
          applied: ids.filter((id) => track(id).services.includes(service)).length,
          unresolved: 0,
        })),
      };
    },
    // The fixture cover for every track that has an album, so tests see both art and the initials fallback.
    "art.get": async (p) => {
      if (track(p.trackId).album === null) return null;
      const size = Math.min(p.width, p.height, ART_FIXTURE_PX);
      artDir ??= mkdtempSync(join(tmpdir(), "wv-fake-art-"));
      const path = join(artDir, `${size}.png`);
      await new Bun.Image(ART_FIXTURE).resize(size, size).png().write(path);
      return {
        trackId: p.trackId,
        path,
        width: size,
        height: size,
        color: "#8c6a5a",
        palette: { hue: 205, sat: 0.36, accentHue: 198, accentSat: 0.62 },
      };
    },
    "lyrics.get": (p) => lyricsFor(track(p.trackId), s.lyricOffsets.get(p.trackId) ?? 0),
    "lyrics.offset": (p) => {
      s.lyricOffsets.set(p.trackId, p.ms);
      return lyricsFor(track(p.trackId), p.ms);
    },
    "match.candidates": (p) => {
      const m = matchCandidatesFor(track(p.trackId));
      return { ...m, track: info(track(p.trackId)) };
    },
    "match.preview": () => ({ ok: true }),
    "match.pin": (p) => {
      const t = track(p.trackId);
      t.confidence = null;
      t.flagged = false;
      return { trackId: t.id };
    },
    "config.get": () => ({ config: s.config, path: "/config/wv/config.toml" }),
    "config.set": (p) => {
      const keys = p.key.split(".");
      let node = s.config as unknown as Record<string, unknown>;
      for (const k of keys.slice(0, -1)) {
        const next = node[k];
        if (typeof next !== "object" || next === null)
          throw new RpcError(RpcCode.INVALID_PARAMS, `unknown key ${p.key}`);
        node = next as Record<string, unknown>;
      }
      const last = keys.at(-1)!;
      if (!(last in node)) throw new RpcError(RpcCode.INVALID_PARAMS, `unknown key ${p.key}`);
      node[last] = p.value;
      emit("config.changed", { key: p.key, value: p.value });
      if (keys[0] === "discord") emit("discord.changed", discordView());
      return { key: p.key, value: p.value, restart: s.restartKeys.includes(p.key) };
    },
    "discord.status": () => discordView(),
    "network.status": () => ({ online: s.online }),
    "spotify.devices": () => {
      const { enabled, engine, device } = s.config.sources.spotify;
      const chosen = device || s.spotify.devices.find((d) => d.active)?.name;
      return {
        enabled,
        engine,
        problem: s.spotify.problem,
        devices: s.spotify.devices.map((d) => ({ ...d, selected: d.name === chosen })),
      };
    },
    "discord.set": (p) => {
      if (p.enabled !== undefined && p.enabled !== s.config.discord.enabled) {
        s.config.discord.enabled = p.enabled;
        emit("config.changed", { key: "discord.enabled", value: p.enabled });
      }
      if (p.private !== undefined) s.discord.private = p.private;
      const v = discordView();
      emit("discord.changed", v);
      return v;
    },
    "ui.get": (p) => ({
      values: Object.fromEntries(p.keys.filter((k) => s.ui.has(k)).map((k) => [k, s.ui.get(k)])),
    }),
    "ui.mode": ({ mode }) => {
      const open = server.hasSubscriber("ui.mode");
      if (open) emit("ui.mode", { mode });
      return { open };
    },
    "ui.set": (p) => {
      s.ui.set(p.key, p.value);
      return { ok: true };
    },
    "providers.list": () => ({ providers: s.lib.providers }),
    "playlists.list": (p) => ({
      playlists: s.lib.playlists
        .map((x) => x.view)
        .filter((v) => !p.service || v.service === p.service),
      groups: s.lib.groups,
    }),
    "playlists.get": (p) => {
      if (p.groupId !== undefined) {
        const items = expand({ group: p.groupId }).map((id, index) => ({
          index,
          track: info(track(id)),
          addedAt: null,
        }));
        return { playlist: null, ...page(items, p.offset, p.limit) };
      }
      const pl = s.lib.playlists.find((x) => x.view.id === p.id);
      if (!pl) throw notFound(`playlist ${p.id}`);
      const items = pl.trackIds.map((id, index) => ({
        index,
        track: info(track(id)),
        addedAt: FIXTURE_NOW - index * 3_600_000,
      }));
      const { items: slice, total } = page(items, p.offset, p.limit);
      return { playlist: pl.view, items: slice, total };
    },
    "sync.issues": () => ({ issues: s.lib.issues }),
    "sync.resolve": (p) => {
      const at = s.lib.issues.findIndex((i) => i.id === p.issueId);
      if (at < 0) throw notFound(`issue ${p.issueId}`);
      return s.lib.issues.splice(at, 1)[0]!;
    },
    "downloads.list": (p) => {
      const jobs = s.lib.downloads
        .filter((d) => !p.status || p.status.includes(d.status))
        .slice(0, p.limit);
      const counts = { queued: 0, running: 0, done: 0, failed: 0, canceled: 0 };
      for (const d of s.lib.downloads) counts[d.status]++;
      return { jobs, counts };
    },
    "downloads.enqueue": (p) => {
      const ids =
        p.trackIds ?? (p.current ? [current()?.id ?? 0] : p.target ? expand(p.target) : []);
      let downloaded = 0;
      let active = 0;
      const added: number[] = [];
      for (const id of ids) {
        const t = track(id);
        if (t.local) downloaded++;
        else if (
          s.lib.downloads.some(
            (d) => d.trackId === id && (d.status === "queued" || d.status === "running"),
          )
        )
          active++;
        else {
          const job = {
            ...s.lib.downloads[0]!,
            id: s.lib.downloads.length + 1,
            trackId: id,
            track: info(t),
          };
          Object.assign(job, {
            status: "queued",
            progress: 0,
            speedBps: null,
            etaS: null,
            error: null,
            path: null,
            attempts: 0,
          });
          s.lib.downloads.push(job);
          added.push(job.id);
        }
      }
      return { ids: added, skipped: { downloaded, active } };
    },
    "downloads.cancel": (p) => {
      let changed = 0;
      for (const d of s.lib.downloads)
        if ((p.all || p.ids?.includes(d.id)) && (d.status === "queued" || d.status === "running")) {
          d.status = "canceled";
          changed++;
        }
      return { changed };
    },
    "library.scan": () => ({
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: s.lib.tracks.filter((t) => t.local).length,
      errors: [],
      durationMs: 12,
    }),
    "providers.login.begin": (p) => {
      const loginId = `login-${s.logins.size + 1}`;
      const method = p.method ?? (p.provider === "spotify-api" ? "oauth" : "import");
      const b = method === "import" ? s.loginBrowsers : null;
      const browser = p.browser ?? b?.preferred;
      if (b && !browser)
        throw new RpcError(RpcCode.AMBIGUOUS, "several browsers", { choices: b.found });
      const view: LoginView = {
        ...(b && browser
          ? {
              browser,
              ...(p.browser ? {} : { otherBrowsers: b.found.filter((x) => x !== browser) }),
            }
          : {}),
        loginId,
        provider: p.provider,
        method,
        state: "pending",
        ...(method === "oauth"
          ? { url: "https://accounts.example.test/authorize?client=wv" }
          : { message: "Importing cookies from your browser…" }),
      };
      s.logins.set(loginId, { view, polls: 0 });
      return view;
    },
    "providers.login.poll": (p) => {
      const l = s.logins.get(p.loginId);
      if (!l) throw notFound(`login ${p.loginId}`);
      if (l.view.state !== "pending") return l.view;
      if (++l.polls <= s.loginPolls) return l.view;
      if (s.loginBrowsers && l.view.browser !== s.loginBrowsers.loggedIn) {
        l.view = { ...l.view, state: "failed", error: `${l.view.browser} has no login` };
        return l.view;
      }
      if (s.loginResult === "failed") {
        l.view = { ...l.view, state: "failed", error: "the browser has no cookies for this site" };
        return l.view;
      }
      const account = { name: "Demo Listener" };
      l.view = { ...l.view, state: "done", account };
      setProvider(l.view.provider, { state: "ok", account, message: undefined });
      return l.view;
    },
    "providers.login.cancel": (p) => {
      const l = s.logins.get(p.loginId);
      if (!l) throw notFound(`login ${p.loginId}`);
      if (l.view.state === "pending") l.view = { ...l.view, state: "canceled" };
      return l.view;
    },
    "providers.logout": (p) =>
      setProvider(p.provider, {
        state: p.provider === "ytmusic" ? "anonymous" : "needs-login",
        account: null,
        loginExpiresAt: undefined,
        message: undefined,
      }),
    "playlists.sync": (p) => {
      const groups: GroupSyncView[] = s.lib.groups
        .filter((g) => p.groupId === undefined || g.id === p.groupId)
        .map((g) => {
          if (g.mode === "view")
            return { groupId: g.id, name: g.name, plan: null, applied: false, skipped: "view" };
          // Union of the members; each side lacks what the others have (tracks not on its service stay unresolved).
          const lists = g.members.map(
            (m) => s.lib.playlists.find((x) => x.view.id === m.id)?.trackIds ?? [],
          );
          const union = [...new Set(lists.flat())];
          const sides: PlanSideView[] = g.members.map((m, i) => {
            const missing = union
              .filter((id) => !lists[i]!.includes(id))
              .map((id) => info(track(id)));
            return {
              service: m.service,
              playlistId: m.id,
              playlistName: m.name,
              add: missing.filter((t) => t.services.includes(m.service)),
              remove: [],
              unresolved: missing
                .filter((t) => !t.services.includes(m.service))
                .map((t) => ({ track: t, reason: "unmatched" as const })),
            };
          });
          const plan = {
            groupId: g.id,
            name: g.name,
            mode: g.mode,
            sides,
            empty: sides.every((x) => !x.add.length && !x.remove.length),
          };
          if (p.dryRun) return { groupId: g.id, name: g.name, plan, applied: false };
          if (!g.confirmed && !p.confirm)
            return { groupId: g.id, name: g.name, plan, applied: false, skipped: "unconfirmed" };
          g.confirmed = true;
          sides.forEach((side, i) => lists[i]!.push(...side.add.map((t) => t.id)));
          return { groupId: g.id, name: g.name, plan, applied: true };
        });
      return { services: [], groups, runId: p.dryRun ? null : "run-1", durationMs: 20 };
    },
    "downloads.retry": (p) => {
      let changed = 0;
      for (const d of s.lib.downloads)
        if (
          (p.failed ? d.status === "failed" : p.ids?.includes(d.id)) &&
          (d.status === "failed" || d.status === "canceled")
        ) {
          Object.assign(d, { status: "queued", error: null, progress: 0 });
          changed++;
        }
      return { changed };
    },
  };

  const handlers = Object.fromEntries(
    (Object.keys(ParamSchemas) as Method[]).map((m) => {
      const h = impl[m] as Handler<Method> | undefined;
      const wrapped: Handler<Method> = (params, conn) => {
        calls.push({ method: m, params });
        if (!h) throw new RpcError(RpcCode.METHOD_NOT_FOUND, `${m} isn't in the fake daemon`);
        const failure = s.failures.get(m);
        if (failure) throw new RpcError(RpcCode.PROVIDER_ERROR, failure);
        return h(params, conn);
      };
      return [m, wrapped];
    }),
  ) as unknown as Handlers;

  // Handlers above reach `server` through closures; none runs before it listens.
  const server = new RpcServer(socket, handlers, nullLogger);
  server.listen();

  return {
    socket,
    state: s,
    calls,
    mutations: () => calls.filter((c) => !READ_METHODS[c.method]),
    emit,
    emitPlayer,
    discordView,
    setYoutubeFailing(failing) {
      emit("network.changed", { online: s.online, ...(failing ? { youtubeFailing: true } : {}) });
    },
    setOnline(online) {
      s.online = online;
      emit("network.changed", { online });
    },
    setProvider,
    snapshot,
    queueView,
    get connections() {
      return server.connections;
    },
    close() {
      server.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
      if (artDir) rmSync(artDir, { recursive: true, force: true });
    },
  };
}
