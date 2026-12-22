import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL, VERSION } from "../../src/core/version.ts";

/**
 * M1 acceptance (PLAN §25): the real CLI auto-starts a real daemon that drives a real mpv (null audio output).
 * Waits here poll for observable state with deadlines; they exercise real process timing, so fake timers can't help.
 */

const haveTools = !!(Bun.which("mpv") && Bun.which("ffmpeg") && Bun.which("ffprobe"));
/** The executable named by WV_E2E_BIN, else the sources. */
const WV = process.env.WV_E2E_BIN
  ? [resolve(process.env.WV_E2E_BIN)]
  : [process.execPath, resolve(import.meta.dir, "../../src/bin/wv.ts")];
const home = mkdtempSync(join(tmpdir(), "wv-e2e-"));
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  HOME: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"),
  XDG_RUNTIME_DIR: join(home, "run"),
  // Never the developer's keyring, desktop, or ListenBrainz account.
  DBUS_SESSION_BUS_ADDRESS: "",
  WV_MPV_ARGS: "--ao=null",
  NO_COLOR: "1",
};

async function wv(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([...WV, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, out, err };
}

async function status(): Promise<{
  status: string;
  track: { title: string } | null;
  positionMs: number;
  volume: number;
}> {
  const r = await wv("status", "--json");
  expect(r.code).toBe(0);
  return JSON.parse(r.out);
}

async function until<T>(
  probe: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!ok(last) && Date.now() < deadline) {
    await Bun.sleep(100);
    last = await probe();
  }
  return last;
}

beforeAll(async () => {
  if (!haveTools) return;
  const music = join(home, "Music", "Tester", "Tones");
  mkdirSync(music, { recursive: true });
  mkdirSync(join(home, "config", "wv"), { recursive: true });
  writeFileSync(
    join(home, "config", "wv", "config.toml"),
    // Local playback only: this test must not depend on the network.
    `[library]\nroot = "${join(home, "Music")}"\n\n[providers.ytmusic]\nenabled = false\n`,
  );
  await Promise.all(
    ["One", "Two", "Three"].map((name, i) => {
      const p = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `sine=f=${300 + i * 100}:d=90`,
          "-b:a",
          "16k",
          "-metadata",
          `title=Song ${name}`,
          "-metadata",
          "artist=Tester",
          "-metadata",
          "album=Tones",
          "-metadata",
          `track=${i + 1}`,
          join(music, `${i + 1} ${name}.opus`),
        ],
        { stdout: "ignore", stderr: "inherit" },
      );
      return p.exited;
    }),
  );
});

afterAll(async () => {
  await wv("daemon", "stop");
});

test.skipIf(!haveTools)(
  "play, skip, volume, seek, status and mpv crash recovery through the daemon",
  async () => {
    const scan = await wv("library", "scan");
    expect(scan.code).toBe(0);
    expect(scan.out).toContain("3 added");

    const play = await wv("play", "--album", "tones");
    expect(play.code).toBe(0);
    let s = await until(status, (x) => x.status === "playing", 3000);
    expect(s.track?.title).toBe("Song One");

    expect((await wv("next")).code).toBe(0);
    expect((await status()).track?.title).toBe("Song Two");

    expect((await wv("volume", "+10")).code).toBe(0);
    expect((await status()).volume).toBe(80);

    expect((await wv("seek", "1:00")).code).toBe(0);
    s = await status();
    expect(s.positionMs).toBeGreaterThanOrEqual(60_000);

    // Kill mpv: the daemon respawns it and resumes where it was (< 2 s).
    const pgrep = Bun.spawnSync(["pgrep", "-f", join(home, "run", "wv", "mpv.sock")]);
    const pid = Number(pgrep.stdout.toString().trim().split("\n")[0]);
    expect(pid).toBeGreaterThan(0);
    process.kill(pid, "SIGKILL");
    const started = Date.now();
    await until(
      async () =>
        Bun.spawnSync(["pgrep", "-f", join(home, "run", "wv", "mpv.sock")])
          .stdout.toString()
          .trim(),
      (out) => out !== "" && !out.split("\n").includes(String(pid)),
      2000,
    );
    s = await until(status, (x) => x.status === "playing" && x.positionMs >= 59_000, 2000);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(s.track?.title).toBe("Song Two");
    expect(s.positionMs).toBeGreaterThanOrEqual(59_000);

    // Ambiguous queries fail with exit 4 when nobody can pick.
    const amb = await wv("play", "song");
    expect(amb.code).toBe(4);
  },
  30_000,
);

/** Introduce ourselves to the running daemon as a client of another version. */
async function helloAs(version: string): Promise<{ pid: number; restarting?: boolean }> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const s = await Bun.connect({
    unix: join(home, "run", "wv", "wvd.sock"),
    socket: { data: (_s, d) => resolve(d.toString()) },
  });
  const params = { client: "cli", version, protocol: PROTOCOL };
  s.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "system.hello", params })}\n`);
  const { result } = JSON.parse(await promise);
  s.end();
  return result;
}

test.skipIf(!haveTools)(
  "after an update the old daemon makes way for the new version, but not while music plays",
  async () => {
    expect((await wv("play", "--album", "tones")).code).toBe(0);
    await until(status, (x) => x.status === "playing", 3000);
    const { pid, restarting } = await helloAs("999.0.0");
    expect(restarting).toBeUndefined();
    expect((await status()).status).toBe("playing");

    expect((await wv("pause")).code).toBe(0);
    expect((await helloAs("0.0.1")).restarting).toBeUndefined();
    expect(await helloAs("999.0.0")).toMatchObject({ pid, restarting: true });
    await until(
      async () => existsSync(join(home, "run", "wv", "wvd.sock")),
      (up) => !up,
      3000,
    );
    // The next command starts the new one, with the queue still there.
    expect((await status()).track?.title).toBe("Song One");
    expect((await helloAs(VERSION)).pid).not.toBe(pid);
  },
  30_000,
);

test("restart replaces the daemon and leaves the new one running", async () => {
  const pid = async () => {
    const r = await wv("daemon", "status", "--json");
    return (JSON.parse(r.out) as { pid?: number }).pid;
  };
  expect((await wv("daemon", "start")).code).toBe(0);
  const before = await pid();
  const r = await wv("daemon", "restart", "--json");
  expect(r.code).toBe(0);
  const after = (JSON.parse(r.out) as { pid: number }).pid;
  expect(after).not.toBe(before!);
  // Long enough for the old daemon to have finished its shutdown.
  await Bun.sleep(500);
  expect(await pid()).toBe(after);
}, 30_000);
