import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import {
  buildActivity,
  type DiscordActivity,
  type DiscordConfig,
  fitText,
  sameActivity,
} from "../../../src/daemon/integrations/discord/activity.ts";
import {
  DiscordIpc,
  DiscordIpcError,
  encodeFrame,
  FrameReader,
  findSockets,
  Op,
  socketDirs,
} from "../../../src/daemon/integrations/discord/ipc.ts";
import {
  DEFAULT_CLIENT_ID,
  type DiscordHub,
  DiscordService,
  type DiscordTiming,
} from "../../../src/daemon/integrations/discord/service.ts";
import type { PlaybackListener, TrackFacts } from "../../../src/daemon/integrations/hub.ts";
import type { DiscordView, PlayerSnapshot, TrackInfo } from "../../../src/ipc/protocol.ts";

// The service tests talk to a real unix socket, so they run on the real clock with millisecond timings; the short
// sleeps only back "nothing more was sent" assertions.

const NOW = 1_800_000_000_000;

function track(o: Partial<TrackInfo> = {}): TrackInfo {
  return {
    id: 1,
    title: "Song",
    artists: ["Artist"],
    album: "Album",
    year: 2020,
    durationMs: 200_000,
    source: "ytmusic",
    path: null,
    services: ["ytmusic"],
    local: false,
    liked: [],
    confidence: null,
    ...o,
  };
}

function snap(o: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  return {
    status: "playing",
    track: track(),
    positionMs: 30_000,
    durationMs: 200_000,
    volume: 50,
    muted: false,
    shuffle: false,
    repeat: "off",
    index: 0,
    queueLength: 1,
    engine: "mpv",
    sampledAt: NOW,
    stream: null,
    ...o,
  };
}

function facts(o: Partial<TrackFacts> = {}): TrackFacts {
  return {
    trackId: 1,
    albumArtist: null,
    isrc: null,
    trackNo: null,
    spotifyId: null,
    videoId: "dQw4w9WgXcQ",
    artUrl: "https://lh3.googleusercontent.com/cover=w512-h512",
    ...o,
  };
}

function config(o: Partial<DiscordConfig> = {}): DiscordConfig {
  return {
    enabled: true,
    client_id: "",
    show_when_paused: false,
    hide_local_files: false,
    buttons: true,
    blocklist: [],
    ...o,
  };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

/** What the fake reads from the client: a handshake, SET_ACTIVITY, PONG or CLOSE. */
interface FakeMsg {
  client_id?: string;
  cmd?: string;
  nonce?: string;
  args?: { activity: DiscordActivity | null };
}

/** A Discord client's RPC socket: READY on handshake, answers SET_ACTIVITY, records everything. */
class FakeDiscord {
  readonly handshakes: string[] = [];
  readonly activities: (DiscordActivity | null)[] = [];
  readonly pongs: unknown[] = [];
  closes = 0;
  readonly #sockets = new Set<Socket>();
  #server: Server | null = null;

  constructor(
    readonly path: string,
    readonly opts: {
      /** Refuse the handshake with CLOSE and this code. */
      refuse?: number;
      /** Answer SET_ACTIVITY with an ERROR. */
      reject?: (a: DiscordActivity | null) => boolean;
      /** Send READY in two chunks, with a PING merged into the second. */
      splitReady?: boolean;
    } = {},
  ) {}

  async start(): Promise<this> {
    const server = createServer((s) => this.#accept(s));
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(this.path, resolve);
    await promise;
    this.#server = server;
    return this;
  }

  get connected(): number {
    return this.#sockets.size;
  }

  /** Discord quitting: every connection drops and the socket goes. */
  async stop(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#server?.close(() => resolve());
    await promise;
    rmSync(this.path, { force: true });
  }

  #accept(s: Socket): void {
    this.#sockets.add(s);
    s.on("close", () => this.#sockets.delete(s));
    s.on("error", () => {});
    const reader = new FrameReader();
    s.on("data", (chunk: Buffer) => {
      for (const f of reader.push(chunk)) this.#frame(s, f.op, f.data as FakeMsg);
    });
  }

  #frame(s: Socket, op: number, msg: FakeMsg): void {
    if (op === Op.handshake) {
      this.handshakes.push(msg.client_id ?? "");
      if (this.opts.refuse) {
        s.end(encodeFrame(Op.close, { code: this.opts.refuse, message: "Invalid Client ID" }));
        return;
      }
      const ready = encodeFrame(Op.frame, {
        cmd: "DISPATCH",
        evt: "READY",
        data: { v: 1, user: { id: "0", username: "someone" } },
      });
      if (!this.opts.splitReady) return void s.write(ready);
      s.write(ready.subarray(0, 5));
      setTimeout(
        () => s.write(Buffer.concat([ready.subarray(5), encodeFrame(Op.ping, { n: 7 })])),
        10,
      );
    } else if (op === Op.pong) this.pongs.push(msg);
    else if (op === Op.close) this.closes++;
    else if (op === Op.frame && msg.cmd === "SET_ACTIVITY") {
      const a = msg.args?.activity ?? null;
      if (this.opts.reject?.(a)) {
        s.write(
          encodeFrame(Op.frame, {
            cmd: "SET_ACTIVITY",
            evt: "ERROR",
            nonce: msg.nonce,
            data: { code: 4000, message: 'child "activity" fails' },
          }),
        );
        return;
      }
      this.activities.push(a);
      s.write(encodeFrame(Op.frame, { cmd: "SET_ACTIVITY", evt: null, nonce: msg.nonce, data: a }));
    }
  }
}

let dir: string;
let sock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wv-discord-"));
  sock = join(dir, "discord-ipc-0");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ipc", () => {
  test("frames split across chunks and merged in one chunk", () => {
    const a = encodeFrame(Op.frame, { n: "é".repeat(10) });
    const b = encodeFrame(Op.ping, { n: 2 });
    const r = new FrameReader();
    const got: unknown[] = [];
    for (const byte of a) got.push(...r.push(Buffer.from([byte])));
    expect(got).toEqual([{ op: Op.frame, data: { n: "é".repeat(10) } }]);
    expect(r.push(Buffer.concat([a, b, a.subarray(0, 3)]))).toEqual([
      { op: Op.frame, data: { n: "é".repeat(10) } },
      { op: Op.ping, data: { n: 2 } },
    ]);
    expect(r.push(a.subarray(3))).toHaveLength(1);
  });

  test("an oversized length is refused before buffering it", () => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(Op.frame, 0);
    head.writeUInt32LE(0xffffffff, 4);
    expect(() => new FrameReader(1024).push(head)).toThrow(DiscordIpcError);
  });

  test("socket dirs: XDG first with Flatpak and Snap, then the temp dirs, /tmp last, no duplicates", () => {
    expect(
      socketDirs({ XDG_RUNTIME_DIR: "/run/user/1000", TMPDIR: "/tmp/", TEMP: "/var/t" }),
    ).toEqual([
      "/run/user/1000",
      "/run/user/1000/app/com.discordapp.Discord",
      "/run/user/1000/snap.discord",
      "/tmp",
      "/var/t",
    ]);
  });

  test("findSockets lists only sockets named discord-ipc-N, in order", async () => {
    const flatpak = join(dir, "app", "com.discordapp.Discord");
    mkdirSync(flatpak, { recursive: true });
    await Bun.write(join(dir, "discord-ipc-1"), "not a socket");
    const servers = [
      await new FakeDiscord(join(flatpak, "discord-ipc-0")).start(),
      await new FakeDiscord(join(dir, "discord-ipc-2")).start(),
    ];
    try {
      expect(findSockets([dir, flatpak, join(dir, "missing")]).map((s) => s.path)).toEqual([
        join(dir, "discord-ipc-2"),
        join(flatpak, "discord-ipc-0"),
      ]);
    } finally {
      for (const s of servers) await s.stop();
    }
  });

  test("handshake to READY over split frames, PING answered, SET_ACTIVITY ERROR rejects", async () => {
    const fake = await new FakeDiscord(sock, {
      splitReady: true,
      reject: (a) => a?.details === "bad",
    }).start();
    let closed = "";
    const ipc = await DiscordIpc.connect({
      path: sock,
      clientId: "42",
      onClose: (r) => (closed = r),
    });
    expect(fake.handshakes).toEqual(["42"]);
    await until(() => fake.pongs.length === 1);
    expect(fake.pongs).toEqual([{ n: 7 }]);
    const a = buildActivity(snap(), null, config(), NOW) as DiscordActivity;
    await ipc.setActivity(a);
    expect(fake.activities).toEqual([a]);
    const err = await ipc.setActivity({ ...a, details: "bad" }).catch((e) => e);
    expect(err).toBeInstanceOf(DiscordIpcError);
    expect(err.code).toBe(4000);
    await ipc.close();
    await until(() => fake.closes === 1);
    expect(closed).toBe("closed");
    await fake.stop();
  });

  test("a refused handshake (CLOSE) and a missing socket reject", async () => {
    const fake = await new FakeDiscord(sock, { refuse: 4000 }).start();
    const err = await DiscordIpc.connect({ path: sock, clientId: "x" }).catch((e) => e);
    expect(err).toBeInstanceOf(DiscordIpcError);
    expect(err.code).toBe(4000);
    await fake.stop();
    expect(await DiscordIpc.connect({ path: sock, clientId: "x" }).catch(() => "failed")).toBe(
      "failed",
    );
  });
});

describe("buildActivity", () => {
  test("a YT Music track: song, artists, progress bar, cover, YT Music button", () => {
    const a = buildActivity(
      snap({ positionMs: 30_000, sampledAt: NOW - 2000, track: track({ artists: ["A", "B"] }) }),
      facts(),
      config(),
      NOW,
    );
    expect(a).toEqual({
      type: 2,
      status_display_type: 2,
      details: "Song",
      state: "A, B",
      timestamps: { start: NOW - 32_000, end: NOW - 32_000 + 200_000 },
      assets: {
        large_image: "https://lh3.googleusercontent.com/cover=w512-h512",
        large_text: "Album",
        small_image: "ytmusic",
        small_text: "via YouTube Music",
      },
      buttons: [
        { label: "Open in YT Music", url: "https://music.youtube.com/watch?v=dQw4w9WgXcQ" },
      ],
    });
  });

  test("a Spotify-linked track streamed from YouTube Music shows that source and both buttons", () => {
    const a = buildActivity(
      snap({ track: track({ services: ["spotify", "ytmusic"] }) }),
      facts({ spotifyId: "4uLU6hMCjMI75M1A2tKUQC" }),
      config(),
      NOW,
    );
    expect(a?.assets.small_image).toBe("ytmusic");
    expect(a?.buttons?.map((b) => b.url)).toEqual([
      "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
      "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    ]);
    expect(buildActivity(snap(), facts(), config({ buttons: false }), NOW)?.buttons).toBe(
      undefined,
    );
  });

  test("a track played through Spotify shows the Spotify image and button", () => {
    const a = buildActivity(
      snap({
        engine: "spotify-connect",
        track: track({ source: "spotify", services: ["spotify", "ytmusic"] }),
      }),
      facts({ spotifyId: "4uLU6hMCjMI75M1A2tKUQC" }),
      config(),
      NOW,
    );
    expect(a?.assets).toMatchObject({ small_image: "spotify", small_text: "via Spotify" });
    expect(a?.buttons?.[0]).toEqual({
      label: "Open in Spotify",
      url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
    });
    const paused = buildActivity(
      snap({ status: "paused", track: track({ source: "spotify" }) }),
      facts(),
      config({ show_when_paused: true }),
      NOW,
    );
    expect(paused?.assets.small_image).toBe("paused");
  });

  test("a local file: no buttons, no path, the wv image; hidden with hide_local_files", () => {
    const t = track({
      source: "local",
      title: "/home/u/Music/untagged.flac",
      album: null,
      path: "/home/u/Music/untagged.flac",
      services: [],
      local: true,
    });
    const a = buildActivity(
      snap({ track: t, durationMs: null }),
      facts({ videoId: null, artUrl: null }),
      config(),
      NOW,
    );
    expect(a?.details).toBe("untagged.flac");
    expect(a?.buttons).toBe(undefined);
    expect(a?.assets).toEqual({
      large_image: "wv",
      small_image: "local",
      small_text: "Local file",
    });
    expect(JSON.stringify(a)).not.toContain("/home");
    // Duration from the track when the player doesn't know it yet.
    expect(a?.timestamps).toEqual({ start: NOW - 30_000, end: NOW - 30_000 + 200_000 });
    expect(buildActivity(snap({ track: t }), null, config({ hide_local_files: true }), NOW)).toBe(
      null,
    );
  });

  test("an unknown duration omits the end", () => {
    const a = buildActivity(
      snap({ durationMs: null, track: track({ durationMs: 0 }) }),
      null,
      config(),
      NOW,
    );
    expect(a?.timestamps).toEqual({ start: NOW - 30_000 });
  });

  test("paused: cleared, or with show_when_paused the song marked Paused without a progress bar", () => {
    const s = snap({ status: "paused" });
    expect(buildActivity(s, facts(), config(), NOW)).toBe(null);
    const a = buildActivity(s, facts(), config({ show_when_paused: true }), NOW);
    expect(a?.details).toBe("Song");
    expect(a?.timestamps).toBe(undefined);
    expect(a?.assets.small_image).toBe("paused");
    expect(a?.assets.small_text).toBe("Paused");
    expect(buildActivity(snap({ status: "stopped" }), facts(), config(), NOW)).toBe(null);
  });

  test("blocklist: an artist exactly (any case), or a part of the title or album", () => {
    const s = snap({
      track: track({ title: "Secret Song", artists: ["Band X"], album: "Hidden Album" }),
    });
    const blocked = (blocklist: string[]) =>
      buildActivity(s, null, config({ blocklist }), NOW) === null;
    expect(blocked(["band x"])).toBe(true);
    expect(blocked(["Band"])).toBe(false);
    expect(blocked(["secret"])).toBe(true);
    expect(blocked(["hidden album"])).toBe(true);
    expect(blocked(["", "  "])).toBe(false);
  });

  test("texts fit Discord's 2–128 limit without splitting a surrogate pair", () => {
    const long = `${"a".repeat(126)}😀😀`;
    const cut = fitText(long) as string;
    expect(cut.length).toBeLessThanOrEqual(128);
    expect(cut).toBe(`${"a".repeat(126)}…`);
    expect(fitText(`${"a".repeat(125)}😀😀`)).toBe(`${"a".repeat(125)}😀…`);
    expect([...(fitText("X") as string)].length).toBe(2);
    expect([...(fitText("😀") as string)].length).toBe(2);
    expect(fitText("  ")).toBe(null);
    const a = buildActivity(
      snap({ track: track({ album: "Y", artists: [] }) }),
      null,
      config(),
      NOW,
    );
    expect(a?.state).toBe(undefined);
    expect(a?.assets.large_text?.startsWith("Y")).toBe(true);
  });

  test("sameActivity ignores progress-bar drift up to 5 s", () => {
    const a = buildActivity(snap(), facts(), config(), NOW);
    expect(sameActivity(a, buildActivity(snap(), facts(), config(), NOW + 4000 + 0))).toBe(true);
    expect(
      sameActivity(a, buildActivity(snap({ positionMs: 34_000 }), facts(), config(), NOW)),
    ).toBe(true);
    expect(
      sameActivity(a, buildActivity(snap({ positionMs: 36_000 }), facts(), config(), NOW)),
    ).toBe(false);
    expect(sameActivity(a, null)).toBe(false);
    expect(sameActivity(null, null)).toBe(true);
  });
});

class FakeHub implements DiscordHub {
  state = snap({ sampledAt: Date.now() });
  facts_: TrackFacts | null = facts();
  readonly #listeners = new Set<PlaybackListener>();

  onPlayback(l: PlaybackListener): () => void {
    this.#listeners.add(l);
    return () => this.#listeners.delete(l);
  }
  snapshot(): PlayerSnapshot {
    return this.state;
  }
  facts(): TrackFacts | null {
    return this.facts_;
  }
  set(
    o: Partial<PlayerSnapshot>,
    change: { track?: boolean; status?: boolean; jumpMs?: number },
  ): void {
    this.state = { ...this.state, sampledAt: Date.now(), ...o };
    for (const l of this.#listeners)
      l(this.state, { track: false, status: false, jumpMs: 0, ...change });
  }
  skip(title: string): void {
    this.set(
      { track: track({ id: title.charCodeAt(0), title }), positionMs: 0, status: "playing" },
      { track: true },
    );
  }
}

const FAST: Partial<DiscordTiming> = {
  coalesceMs: 20,
  bucketSize: 5,
  bucketWindowMs: 1000,
  backoffMinMs: 5000,
  backoffMaxMs: 20_000,
  pollMs: 20,
  replyTimeoutMs: 500,
  closeMs: 400,
};

describe("DiscordService", () => {
  let hub: FakeHub;
  let cfg: DiscordConfig;
  let priv: boolean;
  let views: DiscordView[];
  let svc: DiscordService;
  let fake: FakeDiscord | null;

  function service(timing: Partial<DiscordTiming> = {}): DiscordService {
    svc = new DiscordService({
      hub,
      config: cfg,
      log: nullLogger,
      private: { get: () => priv, set: (on) => void (priv = on) },
      setEnabled: async (on) => {
        cfg.enabled = on;
        svc.configChanged("discord.enabled");
      },
      emit: (v) => views.push(v),
      dirs: [dir],
      timing: { ...FAST, ...timing },
    });
    return svc;
  }
  const details = () => fake?.activities.map((a) => a?.details ?? null);

  beforeEach(() => {
    hub = new FakeHub();
    cfg = config();
    priv = false;
    views = [];
    fake = null;
  });
  afterEach(async () => {
    await svc?.close();
    await fake?.stop();
  });

  test("shows the current track on connect; a loading burst sends once with the final start time", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    expect(fake.handshakes).toEqual([DEFAULT_CLIENT_ID]);
    expect(svc.status()).toEqual({
      enabled: true,
      private: false,
      state: "connected",
      activity: { details: "Song", state: "Artist" },
    });
    expect(views.at(-1)?.state).toBe("connected");

    hub.skip("Next");
    hub.set({ positionMs: 0, durationMs: null }, {});
    hub.set({ positionMs: 0, durationMs: 180_000 }, { jumpMs: -1500 });
    await Bun.sleep(80);
    expect(details()).toEqual(["Song", "Next"]);
    const a = fake.activities[1] as DiscordActivity;
    expect(a.timestamps?.end).toBe((a.timestamps?.start ?? 0) + 180_000);
    expect(Math.abs((a.timestamps?.start ?? 0) - Date.now())).toBeLessThan(500);
  });

  test("never resends an identical activity; a seek over 5 s is sent", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    hub.set({ volume: 10 }, {});
    hub.set({ positionMs: hub.state.positionMs + 2000 }, { jumpMs: 2000 });
    hub.set({}, { status: true });
    await Bun.sleep(80);
    expect(fake.activities).toHaveLength(1);
    hub.set({ positionMs: 150_000 }, { jumpMs: 120_000 });
    await until(() => fake?.activities.length === 2);
    const [before, after] = fake.activities as DiscordActivity[];
    expect((before?.timestamps?.start ?? 0) - (after?.timestamps?.start ?? 0)).toBeGreaterThan(
      100_000,
    );
  });

  test("rate limited to the latest state; pausing right after a run of skips still clears at once", async () => {
    fake = await new FakeDiscord(sock).start();
    service({ bucketWindowMs: 2000 }).start(); // a token every 400 ms
    await until(() => fake?.activities.length === 1);
    for (const t of ["Bb", "Cc", "Dd", "Ee", "Ff"]) {
      hub.skip(t);
      await Bun.sleep(35);
    }
    // 1 + 3 sent; the last token is kept for clearing.
    expect(details()).toEqual(["Song", "Bb", "Cc", "Dd"]);
    const paused = performance.now();
    hub.set({ status: "paused" }, { status: true });
    await until(() => fake?.activities.at(-1) === null);
    expect(performance.now() - paused).toBeLessThan(150);
    hub.set({ status: "playing" }, { status: true });
    await until(() => fake?.activities.at(-1)?.details === "Ff", 2000);
    expect(details()).toEqual(["Song", "Bb", "Cc", "Dd", null, "Ff"]);
  });

  test("Discord restarting: back as soon as its socket reappears, with the current activity", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    await fake.stop();
    await until(() => svc.status().state === "searching");
    expect(svc.status().activity).toBe(null);
    hub.skip("While away");
    // The backoff is 5 s: only noticing the new socket gets it back this fast.
    fake = await new FakeDiscord(sock).start();
    await until(() => fake?.activities.length === 1, 1000);
    expect(details()).toEqual(["While away"]);
    expect(svc.status().state).toBe("connected");
  });

  test("Discord not running at start: searching, then picked up when it starts", async () => {
    service().start();
    await Bun.sleep(50);
    expect(svc.status().state).toBe("searching");
    fake = await new FakeDiscord(sock).start();
    await until(() => fake?.activities.length === 1, 1000);
  });

  test("private mode clears and hides the presence until turned off", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    const v = await svc.set({ private: true });
    expect(priv).toBe(true);
    expect(v).toEqual({ enabled: true, private: true, state: "private", activity: null });
    await until(() => fake?.activities.length === 2);
    expect(fake.activities[1]).toBe(null);
    hub.skip("Hidden");
    await Bun.sleep(60);
    expect(fake.activities).toHaveLength(2);
    // The reply already says what is shown again.
    expect((await svc.set({ private: false })).activity).not.toBeNull();
    await until(() => fake?.activities.length === 3);
    expect(details()).toEqual(["Song", null, "Hidden"]);
  });

  test("disabling clears and disconnects; enabling reconnects", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    const v = await svc.set({ enabled: false });
    expect(v.state).toBe("off");
    await until(() => fake?.connected === 0);
    expect(details()).toEqual(["Song", null]);
    hub.skip("Off");
    await Bun.sleep(50);
    expect(fake.handshakes).toHaveLength(1);
    await svc.set({ enabled: true });
    await until(() => fake?.activities.length === 3);
    expect(details()?.at(-1)).toBe("Off");
  });

  test("a new client_id reconnects as that application", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    cfg.client_id = "123456789";
    svc.configChanged("discord.client_id");
    await until(() => fake?.handshakes.length === 2);
    expect(fake.handshakes[1]).toBe("123456789");
    await until(() => fake?.activities.at(-1)?.details === "Song");
  });

  test("config changes apply at once (blocklist)", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    cfg.blocklist = ["artist"];
    svc.configChanged("discord.blocklist");
    await until(() => fake?.activities.length === 2);
    expect(fake.activities[1]).toBe(null);
  });

  test("a refused activity is not resent until it changes", async () => {
    fake = await new FakeDiscord(sock, { reject: (a) => a?.details === "Bad" }).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    hub.skip("Bad");
    hub.set({ positionMs: 60_000 }, { jumpMs: 60_000 });
    await Bun.sleep(100);
    hub.set({ volume: 1 }, { status: true });
    await Bun.sleep(60);
    expect(details()).toEqual(["Song"]);
    expect(svc.status().state).toBe("connected");
    hub.skip("Good");
    await until(() => fake?.activities.length === 2);
  });

  test("close clears the presence, then disconnects, quickly and once", async () => {
    fake = await new FakeDiscord(sock).start();
    service().start();
    await until(() => fake?.activities.length === 1);
    const t = performance.now();
    const closing = svc.close();
    expect(svc.close()).toBe(closing);
    await closing;
    expect(performance.now() - t).toBeLessThan(500);
    expect(details()).toEqual(["Song", null]);
    await until(() => fake?.connected === 0);
    expect(fake.closes).toBe(1);
  });
});
