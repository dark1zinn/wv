#!/usr/bin/env bun
/**
 * Smoke test of a built wv, run outside the repo in a throwaway HOME:
 *   bun scripts/release-smoke.ts <dist/wv-<target> | wv-player-…tar.gz> [--version-only]
 * An archive is unpacked first. Checks `wv --version`, `wv doctor --json`, then starts the daemon, scans a generated
 * tone, plays it through mpv with null audio and stops the daemon. `--version-only` stops after `--version` (for a
 * binary that runs here but whose platform lacks mpv, e.g. under Rosetta). Needs mpv and ffmpeg otherwise.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "version-only": { type: "boolean", default: false } },
});
const input = positionals[0];
if (!input) {
  console.error(
    "usage: bun scripts/release-smoke.ts <wv binary | release archive> [--version-only]",
  );
  process.exit(2);
}
const { version } = (await Bun.file(join(import.meta.dir, "..", "package.json")).json()) as {
  version: string;
};

const home = mkdtempSync(join(tmpdir(), "wv-smoke-"));
let wvPath = resolve(input);
if (input.endsWith(".tar.gz")) {
  const unpack = Bun.spawnSync(["tar", "-xzf", wvPath, "-C", home], { stderr: "inherit" });
  if (unpack.exitCode !== 0) throw new Error(`can't unpack ${input}`);
  wvPath = join(home, basename(input, ".tar.gz"), "wv");
}

const env: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  XDG_CONFIG_HOME: join(home, "config"),
  XDG_DATA_HOME: join(home, "data"),
  XDG_CACHE_HOME: join(home, "cache"),
  XDG_STATE_HOME: join(home, "state"),
  XDG_RUNTIME_DIR: join(home, "run"),
  // Never a real keyring, desktop or account.
  DBUS_SESSION_BUS_ADDRESS: "",
  WV_MPV_ARGS: "--ao=null",
  NO_COLOR: "1",
};

function wv(...args: string[]): { code: number; out: string; err: string } {
  // cwd outside the repo: the binary must not pick up bunfig.toml, .env or node_modules from it.
  const r = Bun.spawnSync([wvPath, ...args], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}

function check(what: string, ok: boolean, detail: string): void {
  if (!ok) throw new Error(`${what}: ${detail}`);
  console.log(`✓ ${what}`);
}

try {
  const v = wv("--version");
  check(
    "wv --version",
    v.code === 0 && v.out.trim().endsWith(version),
    `${v.code} ${v.out}${v.err}`,
  );
  if (!values["version-only"]) {
    const doctor = wv("doctor", "--json");
    let doc: { v?: number } | null = null;
    try {
      doc = JSON.parse(doctor.out);
    } catch {
      // Reported below.
    }
    // Missing optional tools make doctor exit non-zero; the report itself must be there.
    check("wv doctor --json", doc?.v === 1, `exit ${doctor.code}: ${doctor.out}${doctor.err}`);

    const music = join(home, "Music", "Smoke", "Tones");
    mkdirSync(music, { recursive: true });
    mkdirSync(join(home, "config", "wv"), { recursive: true });
    writeFileSync(
      join(home, "config", "wv", "config.toml"),
      `[library]\nroot = "${join(home, "Music")}"\n\n[providers.ytmusic]\nenabled = false\n`,
    );
    const tone = Bun.spawnSync(
      [
        "ffmpeg",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=30",
        "-b:a",
        "16k",
        "-metadata",
        "title=Smoke Tone",
        "-metadata",
        "artist=Smoke",
        "-metadata",
        "album=Tones",
        join(music, "01 Smoke Tone.opus"),
      ],
      { stderr: "inherit" },
    );
    check("ffmpeg tone", tone.exitCode === 0, "ffmpeg failed");

    const start = wv("daemon", "start");
    check("wv daemon start", start.code === 0, start.out + start.err);
    try {
      const scan = wv("library", "scan");
      check("wv library scan", scan.code === 0, scan.out + scan.err);
      const play = wv("play", "--track", "smoke tone");
      check("wv play", play.code === 0, play.out + play.err);
      let state = { status: "", positionMs: 0 };
      for (let i = 0; i < 50 && !(state.status === "playing" && state.positionMs > 0); i++) {
        await Bun.sleep(100);
        state = JSON.parse(wv("status", "--json").out);
      }
      check(
        "playing through mpv",
        state.status === "playing" && state.positionMs > 0,
        JSON.stringify(state),
      );
    } finally {
      const stop = wv("daemon", "stop");
      check("wv daemon stop", stop.code === 0, stop.out + stop.err);
    }
  }
  console.log(`smoke test passed: ${input}`);
} catch (e) {
  console.error(`✗ ${(e as Error).message}`);
  const log = Bun.file(join(home, "state", "wv", "wvd.log"));
  if (await log.exists()) console.error(`daemon log:\n${await log.text()}`);
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
