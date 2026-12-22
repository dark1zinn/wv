import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { librespotEventHook, loginLibrespot } from "../../../src/cli/librespot.ts";
import type { CliContext } from "../../../src/cli/context.ts";
import { CliError, Exit } from "../../../src/cli/exit.ts";
import { createOut } from "../../../src/cli/output.ts";
import { type Logger, nullLogger } from "../../../src/core/log.ts";
import { PROTOCOL, VERSION } from "../../../src/core/version.ts";
import {
  LibrespotEventMapper,
  LibrespotProcess,
  type LibrespotProcessOptions,
} from "../../../src/daemon/engine/librespot.ts";
import { SpotifyPlaybackError } from "../../../src/daemon/engine/spotify.ts";
import type { SpotifyDeviceEvent } from "../../../src/daemon/engine/spotify-connect.ts";
import { type Handlers, RpcServer } from "../../../src/daemon/server.ts";
import { credentialsFile } from "../../../src/tools/librespot.ts";
import {
  type FakeLibrespot,
  type FakeLibrespotScenario,
  fakeLibrespot,
} from "../../fakes/librespot.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function alive(pid: number): boolean {
  try {
    // A zombie (exited, not yet reaped) has an empty cmdline.
    return readFileSync(`/proc/${pid}/cmdline`, "utf8") !== "";
  } catch {
    return false;
  }
}

function loggedIn(systemCacheDir: string) {
  mkdirSync(systemCacheDir, { recursive: true });
  writeFileSync(
    credentialsFile(systemCacheDir),
    JSON.stringify({ username: "alice", auth_type: 1, auth_data: "ZmFrZQ==" }),
  );
}

/** Captures warnings and errors. */
function recordingLog(): Logger & { errors: string[] } {
  const errors: string[] = [];
  const log: Logger & { errors: string[] } = {
    ...nullLogger,
    errors,
    error: (msg) => void errors.push(msg),
    child: () => log,
  };
  return log;
}

interface Setup {
  /** Has a space, like a home dir might. */
  dir: string;
  fake: FakeLibrespot;
  proc: LibrespotProcess;
  events: SpotifyDeviceEvent[];
  /** `librespot.event` calls the fake daemon got. */
  rpc: { event: string; vars: Record<string, string> }[];
  systemCacheDir: string;
  runtimeDir: string;
}

function setup(
  scenario: FakeLibrespotScenario,
  opts: Partial<LibrespotProcessOptions> & { login?: boolean } = {},
): Setup {
  const dir = mkdtempSync(join(tmpdir(), "wv libre "));
  const fake = fakeLibrespot(dir, scenario);
  const systemCacheDir = join(dir, "sys cache");
  const runtimeDir = join(dir, "run");
  if (opts.login !== false) loggedIn(systemCacheDir);

  // The daemon end of the hook: the real RpcServer feeding `librespot.event` into the process, as wvd does.
  const rpc: Setup["rpc"] = [];
  const socket = join(dir, "wv.sock");
  const hookEntry = join(dir, "hook entry.ts");
  writeFileSync(
    hookEntry,
    `import { librespotEventHook } from ${JSON.stringify(join(import.meta.dir, "../../../src/cli/librespot.ts"))};\nawait librespotEventHook(process.env, process.argv[2] ?? "");\n`,
  );
  const proc = new LibrespotProcess({
    binary: async () => ({ path: fake.path, version: scenario.version ?? "0.8.0" }),
    systemCacheDir,
    cacheDir: join(dir, "audio cache"),
    runtimeDir,
    hook: [process.execPath, hookEntry],
    socket,
    log: nullLogger,
    installHint: async () => "sudo pacman -S librespot",
    settleMs: 100,
    readyTimeoutMs: 5000,
    ...opts,
  });
  const handlers = {
    "system.hello": () => ({
      daemonVersion: VERSION,
      protocol: PROTOCOL,
      pid: process.pid,
      capabilities: [],
    }),
    "librespot.event": (p: { event: string; vars: Record<string, string> }) => {
      rpc.push(p);
      proc.onEvent(p.event, p.vars);
      return { ok: true };
    },
  } as unknown as Handlers;
  const server = new RpcServer(socket, handlers, nullLogger);
  server.listen();
  const events: SpotifyDeviceEvent[] = [];
  proc.on((e) => events.push(e));
  cleanups.push(async () => {
    await proc.stop();
    server.close();
  });
  return { dir, fake, proc, events, rpc, systemCacheDir, runtimeDir };
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

async function failure(p: Promise<unknown>): Promise<SpotifyPlaybackError> {
  const e = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(e instanceof SpotifyPlaybackError))
    throw new Error(`expected a SpotifyPlaybackError, got ${e}`);
  return e;
}

describe("LibrespotProcess", () => {
  test("ensure() starts a private device and stop() leaves no process", async () => {
    const s = setup({});
    expect(await s.proc.ensure()).toBe("wv");
    const pid = s.proc.pid!;
    expect(alive(pid)).toBe(true);
    // Running: a second ensure() doesn't start another.
    expect(await s.proc.ensure()).toBe("wv");
    const [run] = s.fake.runs();
    expect(s.fake.runs()).toHaveLength(1);
    const args = run!.args;
    const flag = (f: string) => args[args.indexOf(f) + 1];
    expect(flag("--name")).toBe("wv");
    expect(flag("--system-cache")).toBe(s.systemCacheDir);
    expect(flag("--autoplay")).toBe("off");
    expect(args).toContain("--disable-discovery");
    expect(statSync(s.systemCacheDir).mode & 0o777).toBe(0o700);
    // librespot splits --onevent on whitespace.
    expect(flag("--onevent")).not.toMatch(/\s/);

    await s.proc.stop();
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(s.runtimeDir, "librespot.pid"))).toBe(false);
  });

  test("a missing or too old librespot is unavailable, with the install command", async () => {
    const missing = setup({}, { binary: async () => null });
    const e1 = await failure(missing.proc.ensure());
    expect(e1.reason).toBe("unavailable");
    expect(e1.message).toContain("sudo pacman -S librespot");

    const old = setup({ version: "0.7.1" });
    const e2 = await failure(old.proc.ensure());
    expect(e2.reason).toBe("unavailable");
    expect(e2.message).toContain("0.7.1");
    expect(old.fake.runs()).toEqual([]);
  });

  test("not logged in is auth, without starting librespot", async () => {
    const s = setup({}, { login: false });
    const e = await failure(s.proc.ensure());
    expect(e.reason).toBe("auth");
    expect(e.message).toContain("wv login spotify --librespot");
    expect(s.fake.runs()).toEqual([]);
  });

  test("a free account is premium; rejected credentials are auth", async () => {
    const free = setup({ account: "free" });
    expect((await failure(free.proc.ensure())).reason).toBe("premium");
    const bad = setup({ badCredentials: true });
    expect((await failure(bad.proc.ensure())).reason).toBe("auth");
  });

  test("a crash is reported, restarted, and given up on after repeated quick failures", async () => {
    const log = recordingLog();
    const s = setup(
      { crashAfterMs: 300, crashRuns: 3 },
      { log, backoff: { minMs: 1, maxMs: 2 }, maxQuickFailures: 3 },
    );
    await s.proc.ensure();
    await until(() => log.errors.length > 0);
    expect(s.fake.runs()).toHaveLength(3);
    expect(s.events.filter((e) => e.type === "lost")).toHaveLength(3);
    expect(s.events[0]).toMatchObject({ type: "lost", error: expect.stringContaining("panicked") });
    expect(s.proc.pid).toBeUndefined();
    // Said once, and nothing is left to restart it.
    expect(log.errors).toHaveLength(1);
    expect(s.fake.runs()).toHaveLength(3);

    // Using Spotify again tries afresh.
    expect(await s.proc.ensure()).toBe("wv");
    expect(s.fake.runs()).toHaveLength(4);
  });

  test("a crash followed by a healthy start recovers", async () => {
    // Well past settleMs: a crash before that is a failed start.
    const s = setup({ crashAfterMs: 300, crashRuns: 1 }, { backoff: { minMs: 1, maxMs: 2 } });
    await s.proc.ensure();
    const first = s.proc.pid;
    await until(
      () => s.fake.runs().length === 2 && s.proc.pid !== undefined && s.proc.pid !== first,
    );
    expect(await s.proc.ensure()).toBe("wv");
    expect(s.fake.runs()).toHaveLength(2);
  });

  test("player events reach the engine through the hook and the daemon socket", async () => {
    const s = setup({
      events: [
        {
          env: {
            PLAYER_EVENT: "track_changed",
            TRACK_ID: "4uLU6hMCjMI75M1A2tKUQC",
            URI: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
            NAME: "Song",
            DURATION_MS: "213000",
          },
        },
        {
          env: { PLAYER_EVENT: "playing", TRACK_ID: "4uLU6hMCjMI75M1A2tKUQC", POSITION_MS: "1200" },
        },
        { env: { PLAYER_EVENT: "volume_changed", VOLUME: "32768" } },
      ],
    });
    // The daemon's environment reaches the hook too; none of it may leave with the event.
    process.env.WV_TEST_SECRET = "hunter2";
    cleanups.push(() => void delete process.env.WV_TEST_SECRET);
    await s.proc.ensure();
    await until(() => s.events.length === 2);
    expect(s.events).toEqual([
      {
        type: "playing",
        uri: "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
        positionMs: 1200,
        durationMs: 213000,
      },
      { type: "volume", percent: 50 },
    ]);
    expect(s.rpc.map((c) => c.event)).toEqual(["track_changed", "playing", "volume_changed"]);
    for (const c of s.rpc) {
      expect(Object.keys(c.vars)).not.toContain("WV_TEST_SECRET");
      expect(Object.keys(c.vars)).not.toContain("PATH");
    }
  });

  test("a librespot left over by a crashed daemon is killed; an unrelated pid is not", async () => {
    const s = setup({});
    mkdirSync(s.runtimeDir, { recursive: true });
    const orphan = Bun.spawn(
      [s.fake.path, "--name", "wv", "--disable-discovery", "--system-cache", s.systemCacheDir],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    cleanups.push(() => orphan.kill("SIGKILL"));
    await until(() => s.fake.runs().length === 1);
    writeFileSync(join(s.runtimeDir, "librespot.pid"), `${orphan.pid}\n`);
    await s.proc.ensure();
    await until(() => !alive(orphan.pid), 2000);
    await s.proc.stop();

    // Our own pid isn't a librespot: left alone.
    writeFileSync(join(s.runtimeDir, "librespot.pid"), `${process.pid}\n`);
    expect(await s.proc.ensure()).toBe("wv");
  });
});

describe("LibrespotEventMapper", () => {
  test("maps librespot's events and variables", () => {
    const m = new LibrespotEventMapper();
    const id = "6rqhFgbbKwnb9MLmUQDhG6";
    // Before track_changed: the uri from the id, no duration.
    expect(m.map("paused", { TRACK_ID: id, POSITION_MS: "5" })).toEqual({
      type: "paused",
      uri: `spotify:track:${id}`,
      positionMs: 5,
    });
    // Position unknown: nothing to report.
    expect(m.map("playing", { TRACK_ID: id })).toBeNull();
    expect(
      m.map("track_changed", { TRACK_ID: id, URI: `spotify:episode:${id}`, DURATION_MS: "9000" }),
    ).toBeNull();
    expect(m.map("seeked", { TRACK_ID: id, POSITION_MS: "4000" })).toEqual({
      type: "seeked",
      positionMs: 4000,
      uri: `spotify:episode:${id}`,
    });
    expect(m.map("end_of_track", { TRACK_ID: id })).toEqual({
      type: "ended",
      uri: `spotify:episode:${id}`,
    });
    expect(m.map("unavailable", { TRACK_ID: "x" })).toEqual({
      type: "unavailable",
      uri: "spotify:track:x",
    });
    expect(m.map("volume_changed", { VOLUME: "65535" })).toEqual({ type: "volume", percent: 100 });
    expect(m.map("session_disconnected", { USER_NAME: "alice" })?.type).toBe("lost");
    expect(m.map("preloading", { TRACK_ID: id })).toBeNull();
  });
});

describe("librespotEventHook", () => {
  test("returns quickly and quietly when the daemon isn't running", async () => {
    const t = performance.now();
    await librespotEventHook({ PLAYER_EVENT: "playing" }, join(tmpdir(), "wv-no-such.sock"));
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe("loginLibrespot", () => {
  async function freePort(): Promise<number> {
    const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = s.port!;
    await s.stop(true);
    return port;
  }

  function cli(): { ctx: CliContext; stderr: string[] } {
    const stderr: string[] = [];
    const out = createOut(
      { json: false, color: "never", quiet: false, verbose: false, noDaemon: true },
      { stdout: { write: () => {} }, stderr: { write: (s) => void stderr.push(s) }, env: {} },
    );
    return { ctx: { out, env: { HOME: tmpdir() } } as unknown as CliContext, stderr };
  }

  /** The browser: follows librespot's redirect back to its loopback listener. */
  const approve = (url: string) => {
    const redirect = new URL(url).searchParams.get("redirect_uri")!;
    void fetch(`${redirect}?code=fake-code`);
  };

  test("runs librespot's OAuth login, opens and prints the URL, and keeps the credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv login "));
    const fake = fakeLibrespot(dir, { user: "alice" });
    const systemCacheDir = join(dir, "sys");
    const { ctx, stderr } = cli();
    const opened: string[] = [];
    const r = await loginLibrespot({
      ctx,
      binary: async () => ({ path: fake.path, version: "0.8.0" }),
      systemCacheDir,
      oauthPort: await freePort(),
      settleMs: 100,
      openBrowser: (url) => {
        opened.push(url);
        approve(url);
      },
    });
    expect(r).toEqual({ user: "alice" });
    expect(opened).toHaveLength(1);
    expect(stderr.join("")).toContain(opened[0]!);
    expect(existsSync(credentialsFile(systemCacheDir))).toBe(true);
    const [run] = fake.runs();
    expect(alive(run!.pid)).toBe(false);
  });

  test("a free account fails and keeps the previous login", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wv login "));
    const fake = fakeLibrespot(dir, { account: "free", user: "bob" });
    const systemCacheDir = join(dir, "sys");
    loggedIn(systemCacheDir);
    const before = readFileSync(credentialsFile(systemCacheDir), "utf8");
    const { ctx } = cli();
    const e = await loginLibrespot({
      ctx,
      binary: async () => ({ path: fake.path, version: "0.8.0" }),
      systemCacheDir,
      oauthPort: await freePort(),
      settleMs: 2000,
      openBrowser: approve,
    }).catch((e: unknown) => e);
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exit).toBe(Exit.authRequired);
    expect((e as CliError).message).toContain("Premium");
    expect(readFileSync(credentialsFile(systemCacheDir), "utf8")).toBe(before);
  });

  test("refuses without librespot", async () => {
    const { ctx } = cli();
    const e = await loginLibrespot({
      ctx,
      binary: async () => null,
      systemCacheDir: join(tmpdir(), "unused"),
      openBrowser: () => {},
    }).catch((e: unknown) => e);
    expect((e as CliError).exit).toBe(Exit.dependencyMissing);
  });
});
