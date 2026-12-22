import { pathToFileURL } from "node:url";
import {
  DBusConnection,
  DBusError,
  DBusErrors,
  type DBusInterface,
  type PropertyDef,
} from "../../core/dbus/client.ts";
import { type DBusValue, Variant } from "../../core/dbus/wire.ts";
import type { Logger } from "../../core/log.ts";
import type { PlayerSnapshot, RepeatMode } from "../../ipc/protocol.ts";
import type { PlaybackChange, PlaybackHub } from "./hub.ts";

/**
 * MPRIS (PLAN §20): `org.mpris.MediaPlayer2.wv` on the session bus, so media keys, desktop widgets and `playerctl`
 * see and drive wv. Only the hub is read; everything that changes playback goes through {@link MprisControl}.
 */

/** What MPRIS clients may do to the player (the daemon's Player behind it). */
export interface MprisControl {
  play(): Promise<unknown>;
  pause(): Promise<unknown>;
  playPause(): Promise<unknown>;
  stop(): Promise<unknown>;
  next(): Promise<unknown>;
  previous(): Promise<unknown>;
  seekBy(ms: number): Promise<unknown>;
  seekTo(ms: number): Promise<unknown>;
  setVolume(percent: number): Promise<unknown>;
  setShuffle(on: boolean): Promise<unknown>;
  setRepeat(mode: RepeatMode): Promise<unknown>;
}

export interface MprisOptions {
  hub: PlaybackHub;
  log: Logger;
  control: MprisControl;
  /** The track's cached cover as a local path (or URL), null when there is none. */
  art: (trackId: number) => Promise<string | null>;
  /** Where DBUS_SESSION_BUS_ADDRESS comes from; injected so tests never reach the user's bus. */
  env?: Record<string, string | undefined>;
}

const PATH = "/org/mpris/MediaPlayer2";
const ROOT = "org.mpris.MediaPlayer2";
const PLAYER = "org.mpris.MediaPlayer2.Player";
const BUS_NAME = "org.mpris.MediaPlayer2.wv";
const NO_TRACK = "/org/mpris/MediaPlayer2/TrackList/NoTrack";
/** RequestName: fail instead of queueing when the name is taken. */
const DO_NOT_QUEUE = 4;
const PRIMARY_OWNER = 1;
const ALREADY_OWNER = 4;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 60_000;

const LOOP: Record<RepeatMode, string> = { off: "None", one: "Track", all: "Playlist" };
const REPEAT: Record<string, RepeatMode> = { None: "off", Track: "one", Playlist: "all" };

/** Not under /org/mpris, which the spec reserves. */
export const mprisTrackId = (trackId: number) => `/org/wv/track/${trackId}`;

const micros = (ms: number) => BigInt(Math.round(ms * 1000));

/** Comparable form of a property value, to emit only what changed. */
const key = (v: DBusValue) =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x instanceof Map ? [...x] : x));

interface SnapshotProp {
  type: string;
  get(s: PlayerSnapshot): DBusValue;
  set?(v: DBusValue): Promise<void>;
}

export class MprisService {
  readonly #o: MprisOptions;
  readonly #props: Record<string, SnapshotProp>;
  readonly #interfaces: DBusInterface[];
  #address = "";
  #started = false;
  #closed: Promise<void> | null = null;
  #offHub: (() => void) | null = null;
  #conn: DBusConnection | null = null;
  /** Connected but not yet named; close() must end it too. */
  #connecting: DBusConnection | null = null;
  #abort: AbortController | null = null;
  #retry: Timer | undefined;
  #retryMs = RETRY_MIN_MS;
  /** Whether the last thing logged was a failure, so a bus that stays away is logged once. */
  #failing = false;
  /** Last emitted value of each Player property, by name. */
  #shown = new Map<string, string>();
  /** Facts and art of the current track, fetched once per track. */
  #trackId: number | null = null;
  #facts: { albumArtist: string | null; trackNo: number | null } | null = null;
  #artUrl: string | null = null;

  constructor(opts: MprisOptions) {
    this.#o = opts;
    const c = opts.control;
    const run = (p: () => Promise<unknown>) => () => this.#run(p);
    this.#props = {
      PlaybackStatus: {
        type: "s",
        get: (s) =>
          s.status === "playing" ? "Playing" : s.status === "paused" ? "Paused" : "Stopped",
      },
      LoopStatus: {
        type: "s",
        get: (s) => LOOP[s.repeat],
        set: async (v) => {
          const mode = REPEAT[v as string];
          if (!mode)
            throw new DBusError(DBusErrors.InvalidArgs, `unknown LoopStatus "${String(v)}"`);
          await this.#run(() => c.setRepeat(mode));
        },
      },
      Rate: {
        type: "d",
        get: () => 1,
        // Only normal speed exists; the spec still wants Rate writable.
        set: async () => {},
      },
      Shuffle: {
        type: "b",
        get: (s) => s.shuffle,
        set: (v) => this.#run(() => c.setShuffle(v as boolean)),
      },
      Metadata: { type: "a{sv}", get: (s) => this.#metadata(s) },
      Volume: {
        type: "d",
        get: (s) => s.volume / 100,
        set: (v) => {
          const d = v as number;
          if (Number.isNaN(d)) throw new DBusError(DBusErrors.InvalidArgs, "Volume is NaN");
          return this.#run(() => c.setVolume(Math.round(Math.min(Math.max(d, 0), 1) * 100)));
        },
      },
      MinimumRate: { type: "d", get: () => 1 },
      MaximumRate: { type: "d", get: () => 1 },
      CanGoNext: { type: "b", get: (s) => s.queueLength > 0 },
      CanGoPrevious: { type: "b", get: (s) => s.queueLength > 0 },
      CanPlay: { type: "b", get: (s) => s.track !== null || s.queueLength > 0 },
      CanPause: { type: "b", get: (s) => s.track !== null },
      CanSeek: { type: "b", get: (s) => (s.track ? this.#length(s) > 0 : false) },
      CanControl: { type: "b", get: () => true },
    };

    const player: DBusInterface = {
      name: PLAYER,
      methods: {
        Next: { call: run(() => c.next()) },
        Previous: { call: run(() => c.previous()) },
        Pause: { call: run(() => c.pause()) },
        PlayPause: { call: run(() => c.playPause()) },
        Stop: { call: run(() => c.stop()) },
        Play: { call: run(() => c.play()) },
        Seek: { in: { Offset: "x" }, call: ([offset]) => this.#seek(Number(offset) / 1000) },
        SetPosition: {
          in: { TrackId: "o", Position: "x" },
          call: ([id, pos]) => this.#setPosition(id as string, Number(pos) / 1000),
        },
        OpenUri: {
          in: { Uri: "s" },
          call: () => {
            throw new DBusError(DBusErrors.NotSupported, "wv does not open URIs");
          },
        },
      },
      signals: { Seeked: { Position: "x" } },
      properties: {
        ...Object.fromEntries(
          Object.entries(this.#props).map(([name, p]): [string, PropertyDef] => [
            name,
            { type: p.type, get: () => p.get(opts.hub.snapshot()), set: p.set },
          ]),
        ),
        Position: {
          type: "x",
          get: () => micros(opts.hub.positionMs()),
          emitsChange: false,
        },
      },
    };
    const constant = (type: string, value: DBusValue): PropertyDef => ({ type, get: () => value });
    const root: DBusInterface = {
      name: ROOT,
      // CanRaise and CanQuit are false: both do nothing, as the spec asks.
      methods: { Raise: { call: () => {} }, Quit: { call: () => {} } },
      properties: {
        CanQuit: constant("b", false),
        CanRaise: constant("b", false),
        HasTrackList: constant("b", false),
        Identity: constant("s", "wv"),
        SupportedUriSchemes: constant("as", []),
        SupportedMimeTypes: constant("as", []),
      },
    };
    this.#interfaces = [root, player];
  }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    const address = (this.#o.env ?? process.env).DBUS_SESSION_BUS_ADDRESS;
    if (!address) {
      this.#o.log.info("MPRIS off: no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is unset)");
      return;
    }
    this.#address = address;
    this.#offHub = this.#o.hub.onPlayback((s, change) => this.#onPlayback(s, change));
    this.#track(this.#o.hub.snapshot());
    void this.#connect();
  }

  /** Leaves the bus, which removes wv from every MPRIS client. */
  close(): Promise<void> {
    if (this.#closed) return this.#closed;
    this.#offHub?.();
    this.#offHub = null;
    clearTimeout(this.#retry);
    this.#abort?.abort();
    const conn = this.#conn ?? this.#connecting;
    this.#conn = null;
    this.#closed = conn ? conn.close() : Promise.resolve();
    return this.#closed;
  }

  async #connect(): Promise<void> {
    const ac = new AbortController();
    this.#abort = ac;
    let conn: DBusConnection | null = null;
    try {
      conn = await DBusConnection.connect(this.#address, { signal: ac.signal, checkGuid: false });
      this.#connecting = conn;
      // Exported before the name is taken: clients introspect as soon as it appears.
      conn.export(PATH, this.#interfaces);
      const name = await this.#claimName(conn);
      this.#connecting = null;
      if (this.#closed) return;
      const c = conn;
      c.onClose((e) => this.#lost(c, e));
      if (c.isClosed) throw new Error("D-Bus connection closed");
      this.#conn = c;
      this.#retryMs = RETRY_MIN_MS;
      this.#failing = false;
      this.#shown = this.#values(this.#o.hub.snapshot());
      this.#o.log.info("MPRIS on", { name });
    } catch (e) {
      this.#connecting = null;
      void conn?.close();
      if (this.#closed) return;
      if (!this.#failing)
        this.#o.log.warn("MPRIS: D-Bus session bus unavailable, retrying", { error: e });
      this.#failing = true;
      this.#scheduleRetry();
    }
  }

  async #claimName(conn: DBusConnection): Promise<string> {
    for (const name of [BUS_NAME, `${BUS_NAME}.instance${process.pid}`]) {
      const code = await conn.requestName(name, DO_NOT_QUEUE);
      if (code === PRIMARY_OWNER || code === ALREADY_OWNER) return name;
    }
    throw new Error(`${BUS_NAME} and its instance name are taken`);
  }

  #lost(conn: DBusConnection, e: Error | null): void {
    if (this.#conn !== conn || this.#closed) return;
    this.#conn = null;
    this.#o.log.warn("MPRIS: lost the D-Bus session bus, reconnecting", { error: e });
    this.#failing = true;
    this.#scheduleRetry();
  }

  #scheduleRetry(): void {
    const ms = this.#retryMs;
    this.#retryMs = Math.min(ms * 2, RETRY_MAX_MS);
    this.#retry = setTimeout(() => void this.#connect(), ms);
    this.#retry.unref();
  }

  #onPlayback(s: PlayerSnapshot, change: PlaybackChange): void {
    this.#track(s);
    const conn = this.#conn;
    if (!conn) return;
    this.#emitChanges(conn, s);
    if (change.jumpMs !== 0 && s.track)
      conn.emitSignal(PATH, PLAYER, "Seeked", "x", [micros(this.#o.hub.positionMs(s))]);
  }

  /** On a new current track: its facts now, its art when it arrives (and only while it is still current). */
  #track(s: PlayerSnapshot): void {
    const id = s.track?.id ?? null;
    if (id === this.#trackId) return;
    this.#trackId = id;
    this.#facts = null;
    this.#artUrl = null;
    if (id === null) return;
    try {
      this.#facts = this.#o.hub.facts(id);
    } catch (e) {
      this.#o.log.debug("MPRIS: track facts failed", { trackId: id, error: e });
    }
    this.#o.art(id).then(
      (art) => {
        if (!art || this.#trackId !== id || this.#closed) return;
        this.#artUrl = /^[a-z][a-z0-9+.-]*:/i.test(art) ? art : pathToFileURL(art).href;
        if (this.#conn) this.#emitChanges(this.#conn, this.#o.hub.snapshot());
      },
      (e: unknown) => this.#o.log.debug("MPRIS: art failed", { trackId: id, error: e }),
    );
  }

  #values(s: PlayerSnapshot): Map<string, string> {
    return new Map(Object.entries(this.#props).map(([name, p]) => [name, key(p.get(s))]));
  }

  /** PropertiesChanged with exactly the properties that differ from what clients last saw. */
  #emitChanges(conn: DBusConnection, s: PlayerSnapshot): void {
    const changed: Record<string, Variant> = {};
    let any = false;
    for (const [name, p] of Object.entries(this.#props)) {
      const v = p.get(s);
      const k = key(v);
      if (this.#shown.get(name) === k) continue;
      this.#shown.set(name, k);
      changed[name] = new Variant(p.type, v);
      any = true;
    }
    if (any) conn.emitPropertiesChanged(PATH, PLAYER, changed);
  }

  #length(s: PlayerSnapshot): number {
    return s.durationMs ?? s.track?.durationMs ?? 0;
  }

  #metadata(s: PlayerSnapshot): Record<string, Variant> {
    const t = s.track;
    if (!t) return { "mpris:trackid": new Variant("o", NO_TRACK) };
    const m: Record<string, Variant> = {
      "mpris:trackid": new Variant("o", mprisTrackId(t.id)),
      "xesam:title": new Variant("s", t.title),
    };
    const length = this.#length(s);
    if (length > 0) m["mpris:length"] = new Variant("x", micros(length));
    if (t.artists.length > 0) m["xesam:artist"] = new Variant("as", t.artists);
    if (t.album) m["xesam:album"] = new Variant("s", t.album);
    // Facts and art belong to #trackId; a snapshot of another track (a read racing a change) gets neither.
    if (t.id === this.#trackId) {
      if (this.#facts?.albumArtist)
        m["xesam:albumArtist"] = new Variant("as", [this.#facts.albumArtist]);
      if (this.#facts?.trackNo != null)
        m["xesam:trackNumber"] = new Variant("i", this.#facts.trackNo);
      if (this.#artUrl) m["mpris:artUrl"] = new Variant("s", this.#artUrl);
    }
    return m;
  }

  /** Seek: relative, and past the end means the next track (MPRIS). */
  async #seek(deltaMs: number): Promise<void> {
    const s = this.#o.hub.snapshot();
    if (!s.track) return;
    const length = this.#length(s);
    if (length > 0 && this.#o.hub.positionMs(s) + deltaMs > length)
      return this.#run(() => this.#o.control.next());
    await this.#run(() => this.#o.control.seekBy(Math.round(deltaMs)));
  }

  /** SetPosition: ignored for another track or a position outside it, as the spec asks. */
  async #setPosition(trackId: string, ms: number): Promise<void> {
    const s = this.#o.hub.snapshot();
    if (!s.track || trackId !== mprisTrackId(s.track.id)) return;
    const length = this.#length(s);
    if (ms < 0 || (length > 0 && ms > length)) return;
    await this.#run(() => this.#o.control.seekTo(Math.round(ms)));
  }

  /** Run a control call; its failure (say, an empty queue) becomes the D-Bus error reply. */
  async #run(f: () => Promise<unknown>): Promise<void> {
    try {
      await f();
    } catch (e) {
      throw new DBusError(DBusErrors.Failed, (e as Error).message);
    }
  }
}
