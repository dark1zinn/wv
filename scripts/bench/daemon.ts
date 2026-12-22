import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Result, timings } from "./report.ts";

/**
 * Benches that run the compiled binary: CLI start, `wv next` on a warm daemon, daemon start and idle cost. The daemon
 * is real and sandboxed: temp XDG dirs, no session bus (keyring, MPRIS, notifications), no accounts, every provider
 * off, mpv with null audio. Nothing here reaches the network.
 */

const CLI_RUNS = 50;
const NEXT_RUNS = 50;
const WARMUP = 5;
const DAEMON_STARTS = 10;
/** After start, before idle sampling: the initial scan runs 1 s in, art sweeps a little later. */
const SETTLE_MS = 5_000;
const SAMPLE_EVERY_MS = 1_000;
const TONES = ["One", "Two", "Three", "Four"];

export interface Sandbox {
  dir: string;
  env: Record<string, string>;
  socket: string;
  musicDir: string;
}

export function sandbox(dir: string): Sandbox {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    // Never the developer's keyring, desktop notifications or MPRIS.
    DBUS_SESSION_BUS_ADDRESS: "",
    WV_MPV_ARGS: "--ao=null --vo=null",
    NO_COLOR: "1",
    TERM: "dumb",
  };
  const musicDir = join(dir, "Music");
  mkdirSync(join(dir, "config", "wv"), { recursive: true });
  mkdirSync(musicDir, { recursive: true });
  writeFileSync(
    join(dir, "config", "wv", "config.toml"),
    [
      "[library]",
      `root = "${musicDir}"`,
      "[providers.spotify_web]",
      "enabled = false",
      "[providers.spotify_api]",
      "enabled = false",
      "[providers.ytmusic]",
      "enabled = false",
      "[sources]",
      'order = ["local"]',
      "[playback]",
      "autoplay = false",
      "[discord]",
      "enabled = false",
      "[integrations]",
      "mpris = false",
      'notifications = "off"',
      "",
    ].join("\n"),
  );
  return { dir, env, socket: join(dir, "run", "wv", "wvd.sock"), musicDir };
}

/** Run the binary once and return its wall time; a non-zero exit fails the bench. */
async function timed(bin: string, sb: Sandbox, args: string[]): Promise<number> {
  const t = performance.now();
  const p = Bun.spawn([bin, ...args], { env: sb.env, stdout: "ignore", stderr: "pipe" });
  const code = await p.exited;
  const ms = performance.now() - t;
  if (code !== 0)
    throw new Error(`wv ${args.join(" ")} exited ${code}: ${await new Response(p.stderr).text()}`);
  return ms;
}

async function repeat(bin: string, sb: Sandbox, args: string[], runs: number): Promise<number[]> {
  for (let i = 0; i < WARMUP; i++) await timed(bin, sb, args);
  const out: number[] = [];
  for (let i = 0; i < runs; i++) out.push(await timed(bin, sb, args));
  return out;
}

export async function cliStartBench(bin: string, sb: Sandbox): Promise<Result[]> {
  return timings("cli", "wv --version", await repeat(bin, sb, ["--version"], CLI_RUNS));
}

async function socketUp(socket: string): Promise<boolean> {
  try {
    const s = await Bun.connect({ unix: socket, socket: { data() {} } });
    s.end();
    return true;
  } catch {
    return false;
  }
}

interface Daemon {
  proc: Bun.Subprocess;
  startMs: number;
}

/** Start `wv daemon` and wait until its socket accepts connections (it listens once everything is set up). */
async function startDaemon(bin: string, sb: Sandbox): Promise<Daemon> {
  const t = performance.now();
  const proc = Bun.spawn([bin, "daemon"], { env: sb.env, stdout: "ignore", stderr: "ignore" });
  const deadline = t + 30_000;
  while (!(await socketUp(sb.socket))) {
    if (proc.exitCode !== null)
      throw new Error(`the daemon exited ${proc.exitCode}; see ${sb.dir}/state/wv/wvd.log`);
    if (performance.now() > deadline) throw new Error("the daemon didn't listen within 30 s");
    await Bun.sleep(2);
  }
  return { proc, startMs: performance.now() - t };
}

async function stopDaemon(bin: string, sb: Sandbox, d: Daemon) {
  // `wv daemon stop` saves state and stops mpv; SIGKILL only if it hangs.
  const stop = Bun.spawn([bin, "--no-daemon", "daemon", "stop"], {
    env: sb.env,
    stdout: "ignore",
    stderr: "ignore",
  });
  const exited = await Promise.race([d.proc.exited, Bun.sleep(10_000).then(() => null)]);
  await stop.exited;
  if (exited === null) d.proc.kill("SIGKILL");
}

/** utime + stime in clock ticks, from /proc/<pid>/stat (the command name may hold spaces: split after ")"). */
function cpuTicks(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(fields[11]) + Number(fields[12]);
}

function rssMiB(pid: number): number {
  const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
  return m ? Number(m[1]) / 1024 : Number.NaN;
}

function clockTicks(): number {
  const r = Bun.spawnSync(["getconf", "CLK_TCK"]);
  return Number(r.stdout.toString().trim()) || 100;
}

async function makeTones(sb: Sandbox) {
  const dir = join(sb.musicDir, "Bench", "Tones");
  mkdirSync(dir, { recursive: true });
  await Promise.all(
    TONES.map(async (name, i) => {
      const p = Bun.spawn(
        [
          "ffmpeg",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          `sine=f=${300 + i * 100}:d=30`,
          "-b:a",
          "16k",
          "-metadata",
          `title=Tone ${name}`,
          "-metadata",
          "artist=Bench",
          "-metadata",
          "album=Bench Tones",
          "-metadata",
          `track=${i + 1}`,
          join(dir, `${i + 1} ${name}.opus`),
        ],
        { stdout: "ignore", stderr: "inherit" },
      );
      if ((await p.exited) !== 0) throw new Error("ffmpeg couldn't make the test tones");
    }),
  );
}

export interface DaemonBenchOptions {
  bin: string;
  sb: Sandbox;
  /** Synthetic library database copied in before the first start. */
  dbFile: string;
  idleSeconds: number;
  /** Which parts to run. */
  start: boolean;
  idle: boolean;
  next: boolean;
}

/** Daemon start (×DAEMON_STARTS), then idle CPU/RSS, then `wv next` on the warm daemon. */
export async function daemonBench(o: DaemonBenchOptions): Promise<Result[]> {
  const { bin, sb } = o;
  const results: Result[] = [];
  const linux = process.platform === "linux";
  const haveTools = !!(Bun.which("mpv") && Bun.which("ffmpeg") && Bun.which("ffprobe"));
  mkdirSync(join(sb.dir, "data", "wv"), { recursive: true });
  copyFileSync(o.dbFile, join(sb.dir, "data", "wv", "wv.db"));
  if (o.next && haveTools) await makeTones(sb);

  if (o.start) {
    const starts: number[] = [];
    for (let i = 0; i < DAEMON_STARTS; i++) {
      const d = await startDaemon(bin, sb);
      starts.push(d.startMs);
      await stopDaemon(bin, sb, d);
    }
    results.push(
      ...timings(
        "daemon",
        "daemon start (socket up)",
        starts,
        {},
        "100k-track database, quick_check on open",
      ),
    );
  }
  if (!o.idle && !o.next) return results;

  const d = await startDaemon(bin, sb);
  try {
    if (o.idle) {
      if (!linux) {
        console.error("  idle CPU/RSS: skipped (reads /proc; Linux only)");
      } else {
        await Bun.sleep(SETTLE_MS);
        const pid = d.proc.pid;
        const hz = clockTicks();
        const rss: number[] = [];
        const t0 = performance.now();
        const c0 = cpuTicks(pid);
        const end = t0 + o.idleSeconds * 1000;
        while (performance.now() < end) {
          rss.push(rssMiB(pid));
          await Bun.sleep(Math.min(SAMPLE_EVERY_MS, Math.max(0, end - performance.now())));
        }
        const cpu = ((cpuTicks(pid) - c0) / hz / ((performance.now() - t0) / 1000)) * 100;
        const note = `over ${o.idleSeconds} s, after a ${SETTLE_MS / 1000} s settle`;
        results.push(
          { bench: "daemon", metric: "daemon idle CPU", value: cpu, unit: "%", budget: 0.5, note },
          {
            bench: "daemon",
            metric: "daemon idle RSS (max)",
            value: Math.max(...rss),
            unit: "MiB",
            budget: 120,
            n: rss.length,
            note: "excluding mpv",
          },
        );
      }
    }
    if (o.next) {
      if (!haveTools) {
        console.error("  wv next: skipped (needs mpv, ffmpeg and ffprobe)");
      } else {
        await timed(bin, sb, ["library", "scan"]);
        await timed(bin, sb, ["play", "--album", "bench tones"]);
        await timed(bin, sb, ["repeat", "all"]);
        const samples = await repeat(bin, sb, ["--no-daemon", "next"], NEXT_RUNS);
        results.push(
          ...timings("next", "wv next (warm daemon)", samples, { p95: 60 }, "real mpv, null audio"),
        );
        if (linux)
          results.push({
            bench: "next",
            metric: "daemon RSS after playback",
            value: rssMiB(d.proc.pid),
            unit: "MiB",
            note: "excluding mpv",
          });
      }
    }
  } finally {
    await stopDaemon(bin, sb, d);
  }
  return results;
}
