import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * M2 acceptance (PLAN §25): `wv play "artist song"` streams from YouTube Music through yt-dlp with a Deno-free JS
 * runtime. Needs the network, so it only runs with WV_NET_TESTS=1 (plus mpv and yt-dlp on PATH or managed).
 */

const enabled = process.env.WV_NET_TESTS === "1" && !!Bun.which("mpv") && !!Bun.which("yt-dlp");
/** The executable named by WV_E2E_BIN, else the sources. */
const WV = process.env.WV_E2E_BIN
  ? [resolve(process.env.WV_E2E_BIN)]
  : [process.execPath, resolve(import.meta.dir, "../../src/bin/wv.ts")];
const home = mkdtempSync(join(tmpdir(), "wv-e2e-net-"));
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

interface Status {
  status: string;
  track: { title: string; artists: string[]; source: string } | null;
  positionMs: number;
  index: number;
  queueLength: number;
}

async function status(): Promise<Status> {
  const r = await wv("status", "--json");
  expect(r.code).toBe(0);
  return JSON.parse(r.out);
}

async function until(ok: (s: Status) => boolean, timeoutMs: number): Promise<Status> {
  const deadline = Date.now() + timeoutMs;
  let last = await status();
  while (!ok(last) && Date.now() < deadline) {
    await Bun.sleep(250);
    last = await status();
  }
  return last;
}

/**
 * YouTube answers GitHub's machines with a bot check, which says nothing about wv: such a run can't tell, so it warns
 * instead of failing. Everywhere else a bot check fails the test like any error.
 */
function blockedOnCi(err: string): boolean {
  if (process.env.GITHUB_ACTIONS !== "true" || !/not a bot/i.test(err)) return false;
  console.log("::warning title=Streaming not checked::YouTube asked this machine for a bot check");
  return true;
}

afterAll(async () => {
  if (enabled) await wv("daemon", "stop");
});

test.skipIf(!enabled)(
  'wv play "artist song" streams from YouTube Music without Deno',
  async () => {
    expect(Bun.which("deno", { PATH: env.PATH })).toBeNull();
    const r = await wv("play", "daft punk one more time");
    if (blockedOnCi(r.err)) return;
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const s = await until((x) => x.status === "playing" && x.positionMs > 2000, 30_000);
    expect(s.track).toMatchObject({
      title: "One More Time",
      artists: ["Daft Punk"],
      source: "ytmusic",
    });
    expect(s.positionMs).toBeGreaterThan(2000);
  },
  60_000,
);

test.skipIf(!enabled)(
  "an album plays in order and next moves to its second track",
  async () => {
    const r = await wv("play", "--album", "daft punk discovery");
    if (blockedOnCi(r.err)) return;
    expect(r.code).toBe(0);
    const first = await until((x) => x.status === "playing" && x.positionMs > 1000, 30_000);
    expect(first.queueLength).toBeGreaterThan(10);
    expect(first.track?.title).toBe("One More Time");
    expect((await wv("next")).code).toBe(0);
    const second = await until((x) => x.index === 1 && x.positionMs > 1000, 30_000);
    expect(second.track?.title).toBe("Aerodynamic");
    expect(second.status).toBe("playing");
  },
  90_000,
);
