import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DBusConnection, DBusError, DBusErrors } from "../../../src/core/dbus/client.ts";
import { type DBusValue, type Message, Variant } from "../../../src/core/dbus/wire.ts";
import type { Logger, LogFields } from "../../../src/core/log.ts";
import type {
  PlaybackChange,
  PlaybackHub,
  TrackFacts,
} from "../../../src/daemon/integrations/hub.ts";
import {
  type MprisControl,
  MprisService,
  mprisTrackId,
} from "../../../src/daemon/integrations/mpris.ts";
import type { PlayerSnapshot, TrackInfo } from "../../../src/ipc/protocol.ts";
import { busctlBin, dbusDaemonBin, type PrivateBus, startBus } from "../../fakes/dbus-daemon.ts";

const NAME = "org.mpris.MediaPlayer2.wv";
const PATH = "/org/mpris/MediaPlayer2";
const PLAYER = "org.mpris.MediaPlayer2.Player";
const PROPS = "org.freedesktop.DBus.Properties";

function track(id: number, durationMs = 200_000): TrackInfo {
  return {
    id,
    title: `Song ${id}`,
    artists: ["Artist A", "Artist B"],
    album: "Album",
    year: 2020,
    durationMs,
    source: "local",
    path: null,
    services: [],
    local: true,
    liked: [],
    confidence: null,
  };
}

function snapshot(patch: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  return {
    status: "stopped",
    track: null,
    positionMs: 0,
    durationMs: null,
    volume: 80,
    muted: false,
    shuffle: false,
    repeat: "off",
    index: -1,
    queueLength: 0,
    engine: "mpv",
    sampledAt: 0,
    stream: null,
    ...patch,
  };
}

/** The four things MprisService uses from the hub; positions do not move on their own. */
class FakeHub {
  s = snapshot();
  readonly listeners = new Set<(s: PlayerSnapshot, c: PlaybackChange) => void>();
  onPlayback(l: (s: PlayerSnapshot, c: PlaybackChange) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  snapshot() {
    return this.s;
  }
  positionMs(s = this.s) {
    return s.positionMs;
  }
  facts(trackId: number): TrackFacts {
    return {
      trackId,
      albumArtist: "The Band",
      isrc: null,
      trackNo: trackId + 1,
      spotifyId: null,
      videoId: null,
      artUrl: null,
    };
  }
  emit(patch: Partial<PlayerSnapshot>, change: Partial<PlaybackChange> = {}) {
    const track = patch.track !== undefined && patch.track?.id !== this.s.track?.id;
    this.s = { ...this.s, ...patch };
    for (const l of this.listeners) l(this.s, { track, status: false, jumpMs: 0, ...change });
  }
}

class FakeControl implements MprisControl {
  calls: string[] = [];
  fail = false;
  #rec(c: string) {
    this.calls.push(c);
    return this.fail ? Promise.reject(new Error("the queue is empty")) : Promise.resolve();
  }
  play = () => this.#rec("play");
  pause = () => this.#rec("pause");
  playPause = () => this.#rec("playPause");
  stop = () => this.#rec("stop");
  next = () => this.#rec("next");
  previous = () => this.#rec("previous");
  seekBy = (ms: number) => this.#rec(`seekBy ${ms}`);
  seekTo = (ms: number) => this.#rec(`seekTo ${ms}`);
  setVolume = (p: number) => this.#rec(`volume ${p}`);
  setShuffle = (on: boolean) => this.#rec(`shuffle ${on}`);
  setRepeat = (m: string) => this.#rec(`repeat ${m}`);
}

function recordingLogger(lines: string[]): Logger {
  const log: Logger = {
    debug: () => {},
    info: (m: string) => lines.push(`info ${m}`),
    warn: (m: string) => lines.push(`warn ${m}`),
    error: (m: string, f?: LogFields) => lines.push(`error ${m} ${JSON.stringify(f)}`),
    child: () => log,
  };
  return log;
}

async function until<T>(
  f: () => Promise<T | undefined> | T | undefined,
  what: string,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    // Polls a real dbus-daemon and a real reconnect: there is no event to await across processes.
    await Bun.sleep(20);
  }
}

test("no DBUS_SESSION_BUS_ADDRESS: logs once and stays off", async () => {
  const lines: string[] = [];
  const hub = new FakeHub();
  const svc = new MprisService({
    hub: hub as unknown as PlaybackHub,
    log: recordingLogger(lines),
    control: new FakeControl(),
    art: async () => null,
    env: {},
  });
  svc.start();
  svc.start();
  hub.emit({ status: "playing", track: track(1) });
  await svc.close();
  await svc.close();
  expect(lines).toEqual([
    "info MPRIS off: no D-Bus session bus (DBUS_SESSION_BUS_ADDRESS is unset)",
  ]);
  expect(hub.listeners.size).toBe(0);
});

describe.skipIf(!dbusDaemonBin)("MprisService on a private dbus-daemon", () => {
  let dir: string;
  let bus: PrivateBus;
  let client: DBusConnection;
  let hub: FakeHub;
  let control: FakeControl;
  let svc: MprisService;
  let lines: string[];
  let art: Map<number, PromiseWithResolvers<string | null>>;
  let signals: Message[];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-mpris-"));
    bus = await startBus(dir);
  });
  afterAll(async () => {
    await bus?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const connectClient = async () => {
    client = await DBusConnection.connect(bus.address);
    signals = [];
    client.onSignal((m) => {
      if (m.path === PATH) signals.push(m);
    });
    await client.addMatch(`type='signal',path='${PATH}'`);
  };

  const owner = (name = NAME) =>
    client
      .call({
        destination: "org.freedesktop.DBus",
        path: "/org/freedesktop/DBus",
        interface: "org.freedesktop.DBus",
        member: "NameHasOwner",
        signature: "s",
        body: [name],
      })
      .then(([has]) => (has ? true : undefined));

  beforeEach(async () => {
    lines = [];
    hub = new FakeHub();
    control = new FakeControl();
    art = new Map();
    svc = new MprisService({
      hub: hub as unknown as PlaybackHub,
      log: recordingLogger(lines),
      control,
      art: (id) => {
        const d = Promise.withResolvers<string | null>();
        art.set(id, d);
        return d.promise;
      },
      env: { DBUS_SESSION_BUS_ADDRESS: bus.address },
    });
    await connectClient();
    svc.start();
    await until(owner, "the MPRIS name");
  });
  afterEach(async () => {
    await svc.close();
    await client.close();
  });

  const call = (member: string, signature = "", body: DBusValue[] = [], iface = PLAYER) =>
    client.call({ destination: NAME, path: PATH, interface: iface, member, signature, body });
  const get = async (prop: string, iface = PLAYER) =>
    ((await call("Get", "ss", [iface, prop], PROPS))[0] as Variant).value;
  const set = (prop: string, v: Variant) => call("Set", "ssv", [PLAYER, prop, v], PROPS);
  const errorName = (p: Promise<unknown>) =>
    p.then(
      () => "no error",
      (e: unknown) => (e instanceof DBusError ? e.errorName : String(e)),
    );
  /** The changed properties of the next PropertiesChanged, by name. */
  const nextChange = async () => {
    const m = await until(() => {
      const i = signals.findIndex((s) => s.member === "PropertiesChanged");
      return i < 0 ? undefined : signals.splice(i, 1)[0];
    }, "PropertiesChanged");
    expect(m.body[0]).toBe(PLAYER);
    expect(m.body[2]).toEqual([]);
    return Object.fromEntries([...(m.body[1] as Map<string, Variant>)].map(([k, v]) => [k, v]));
  };

  test("properties: metadata types, Position computed on read, root identity", async () => {
    hub.emit({
      status: "playing",
      track: track(7),
      durationMs: 183_500,
      positionMs: 61_250,
      queueLength: 3,
      index: 0,
      repeat: "all",
      shuffle: true,
    });
    const all = (await call("GetAll", "s", [PLAYER], PROPS))[0] as Map<string, Variant>;
    const sigs = Object.fromEntries([...all].map(([k, v]) => [k, v.signature]));
    expect(sigs).toEqual({
      PlaybackStatus: "s",
      LoopStatus: "s",
      Rate: "d",
      Shuffle: "b",
      Metadata: "a{sv}",
      Volume: "d",
      Position: "x",
      MinimumRate: "d",
      MaximumRate: "d",
      CanGoNext: "b",
      CanGoPrevious: "b",
      CanPlay: "b",
      CanPause: "b",
      CanSeek: "b",
      CanControl: "b",
    });
    expect(all.get("PlaybackStatus")!.value).toBe("Playing");
    expect(all.get("LoopStatus")!.value).toBe("Playlist");
    expect(all.get("Volume")!.value).toBe(0.8);
    expect(all.get("Position")!.value).toBe(61_250_000n);
    expect(all.get("Metadata")!.value).toEqual(
      new Map([
        ["mpris:trackid", new Variant("o", mprisTrackId(7))],
        ["xesam:title", new Variant("s", "Song 7")],
        ["mpris:length", new Variant("x", 183_500_000n)],
        ["xesam:artist", new Variant("as", ["Artist A", "Artist B"])],
        ["xesam:album", new Variant("s", "Album")],
        ["xesam:albumArtist", new Variant("as", ["The Band"])],
        ["xesam:trackNumber", new Variant("i", 8)],
      ]),
    );
    hub.s = { ...hub.s, positionMs: 62_000 };
    expect(await get("Position")).toBe(62_000_000n);

    hub.emit({ status: "stopped", track: null });
    expect(await get("Metadata")).toEqual(
      new Map([["mpris:trackid", new Variant("o", "/org/mpris/MediaPlayer2/TrackList/NoTrack")]]),
    );
    expect(await get("Identity", "org.mpris.MediaPlayer2")).toBe("wv");
    expect(await get("CanQuit", "org.mpris.MediaPlayer2")).toBe(false);
    expect(await get("HasTrackList", "org.mpris.MediaPlayer2")).toBe(false);
    expect(await errorName(get("DesktopEntry", "org.mpris.MediaPlayer2"))).toBe(
      DBusErrors.UnknownProperty,
    );
  });

  test("media-key methods reach the control; failures become errors", async () => {
    for (const m of ["PlayPause", "Play", "Pause", "Stop", "Next", "Previous"]) await call(m);
    expect(control.calls).toEqual(["playPause", "play", "pause", "stop", "next", "previous"]);
    control.fail = true;
    expect(await errorName(call("Next"))).toBe(DBusErrors.Failed);
    expect(await errorName(call("OpenUri", "s", ["file:///x.mp3"]))).toBe(DBusErrors.NotSupported);
    expect(await errorName(call("Nope"))).toBe(DBusErrors.UnknownMethod);
    expect(await errorName(call("Next", "", [], "org.mpris.MediaPlayer2.Nope"))).toBe(
      DBusErrors.UnknownInterface,
    );
  });

  test("Seek and SetPosition", async () => {
    hub.emit({
      status: "playing",
      track: track(1, 100_000),
      durationMs: 100_000,
      positionMs: 40_000,
      queueLength: 2,
    });
    await call("Seek", "x", [5_000_000n]);
    await call("Seek", "x", [-50_000_000n]);
    // Past the end: next track.
    await call("Seek", "x", [61_000_000n]);
    await call("SetPosition", "ox", [mprisTrackId(1), 12_345_000n]);
    // A stale track id, a negative and an out-of-range position: ignored.
    await call("SetPosition", "ox", [mprisTrackId(2), 1_000_000n]);
    await call("SetPosition", "ox", [mprisTrackId(1), -1n]);
    await call("SetPosition", "ox", [mprisTrackId(1), 100_000_001n]);
    expect(control.calls).toEqual(["seekBy 5000", "seekBy -50000", "next", "seekTo 12345"]);
    expect(await errorName(call("Seek", "s", ["5"]))).toBe(DBusErrors.InvalidArgs);
  });

  test("property writes", async () => {
    await set("Volume", new Variant("d", 0.505));
    await set("Volume", new Variant("d", 1.7));
    await set("Volume", new Variant("d", -1));
    await set("Shuffle", new Variant("b", true));
    await set("LoopStatus", new Variant("s", "Track"));
    await set("LoopStatus", new Variant("s", "None"));
    expect(control.calls).toEqual([
      "volume 51",
      "volume 100",
      "volume 0",
      "shuffle true",
      "repeat one",
      "repeat off",
    ]);
    expect(await errorName(set("LoopStatus", new Variant("s", "Forever")))).toBe(
      DBusErrors.InvalidArgs,
    );
    expect(await errorName(set("Volume", new Variant("s", "1")))).toBe(DBusErrors.InvalidArgs);
    expect(await errorName(set("PlaybackStatus", new Variant("s", "Playing")))).toBe(
      DBusErrors.PropertyReadOnly,
    );
    expect(await errorName(set("Position", new Variant("x", 0n)))).toBe(
      DBusErrors.PropertyReadOnly,
    );
  });

  test("PropertiesChanged carries only what changed; identical bursts emit nothing", async () => {
    hub.emit(
      { status: "playing", track: track(1), durationMs: 200_000, queueLength: 1, index: 0 },
      { status: true },
    );
    const first = await nextChange();
    expect(Object.keys(first).sort()).toEqual(
      [
        "CanGoNext",
        "CanGoPrevious",
        "CanPause",
        "CanPlay",
        "CanSeek",
        "Metadata",
        "PlaybackStatus",
      ].sort(),
    );
    expect(first.PlaybackStatus).toEqual(new Variant("s", "Playing"));
    // A burst of identical snapshots, a position update, then one real change: only that one arrives.
    for (let i = 0; i < 5; i++) hub.emit({});
    hub.emit({ positionMs: 1234, sampledAt: 99 });
    hub.emit({ volume: 30 });
    expect(await nextChange()).toEqual({ Volume: new Variant("d", 0.3) });
    hub.emit({ repeat: "one", shuffle: true });
    expect(await nextChange()).toEqual({
      LoopStatus: new Variant("s", "Track"),
      Shuffle: new Variant("b", true),
    });
    expect(signals.filter((s) => s.member === "PropertiesChanged")).toEqual([]);
  });

  test("art arrives late, and a stale track's art is dropped", async () => {
    hub.emit({ status: "playing", track: track(1), queueLength: 2 }, { track: true });
    const before = (await nextChange()).Metadata!.value as Map<string, Variant>;
    expect(before.has("mpris:artUrl")).toBe(false);
    art.get(1)!.resolve(join(dir, "cover 1.jpg"));
    const after = (await nextChange()).Metadata!.value as Map<string, Variant>;
    expect(after.get("mpris:artUrl")).toEqual(new Variant("s", `file://${dir}/cover%201.jpg`));
    expect(after.get("mpris:trackid")).toEqual(new Variant("o", mprisTrackId(1)));

    hub.emit({ track: track(2) }, { track: true });
    hub.emit({ track: track(3) }, { track: true });
    await nextChange();
    await nextChange();
    art.get(2)!.resolve(join(dir, "cover 2.jpg"));
    // The service's handler was attached first, so it has run once this resolves.
    await art.get(2)!.promise;
    hub.emit({ volume: 10 });
    // Track 2's art came after track 3 started: the next change is the volume, not track 2's cover.
    expect(await nextChange()).toEqual({ Volume: new Variant("d", 0.1) });
    expect(((await get("Metadata")) as Map<string, Variant>).has("mpris:artUrl")).toBe(false);
  });

  test("Seeked on a jump, with the new position in µs", async () => {
    hub.emit({ status: "playing", track: track(1), positionMs: 1000 }, { track: true });
    await nextChange();
    hub.emit({ positionMs: 90_000 }, { jumpMs: 89_000 });
    const m = await until(() => signals.find((s) => s.member === "Seeked"), "Seeked");
    expect(m.interface).toBe(PLAYER);
    expect(m.body).toEqual([90_000_000n]);
  });

  test("a second wv takes the instance name", async () => {
    const other = new MprisService({
      hub: hub as unknown as PlaybackHub,
      log: recordingLogger([]),
      control,
      art: async () => null,
      env: { DBUS_SESSION_BUS_ADDRESS: bus.address },
    });
    other.start();
    try {
      await until(() => owner(`${NAME}.instance${process.pid}`), "the instance name");
    } finally {
      await other.close();
    }
  });

  test("busctl drives it like a media-key daemon", async () => {
    if (!busctlBin) return;
    hub.emit({ status: "paused", track: track(4) }, { track: true });
    const busctl = (...args: string[]) =>
      Bun.$`${busctlBin} --address=${bus.address} ${args}`.quiet().text();
    await busctl("call", NAME, PATH, PLAYER, "PlayPause");
    expect(control.calls).toEqual(["playPause"]);
    expect(await busctl("get-property", NAME, PATH, PLAYER, "PlaybackStatus")).toBe('s "Paused"\n');
    await busctl("set-property", NAME, PATH, PLAYER, "Volume", "d", "0.25");
    expect(control.calls).toEqual(["playPause", "volume 25"]);
    const intro = await busctl("introspect", NAME, PATH);
    expect(intro).toMatch(/\.Seeked\s+signal\s+x/);
    expect(intro).toMatch(/\.Position\s+property\s+x\s+\d+\s+(?!emits-change)/);
    expect(intro).toMatch(/\.SetPosition\s+method\s+ox/);
  });

  test("survives a bus restart", async () => {
    await client.close();
    await bus.stop();
    bus = await startBus(dir);
    await connectClient();
    await until(owner, "the MPRIS name after the restart", 8000);
    hub.emit({ volume: 55 });
    expect(await nextChange()).toEqual({ Volume: new Variant("d", 0.55) });
    expect(lines).toEqual([
      "info MPRIS on",
      "warn MPRIS: lost the D-Bus session bus, reconnecting",
      "info MPRIS on",
    ]);
  }, 10_000);
});
