#!/usr/bin/env bun
/**
 * Performance budgets (PLAN §24): `bun scripts/bench.ts [--json] [--binary dist/wv-linux-x64] [--only a,b]
 * [--idle 60] [--no-fail]`. Exits 1 when a result misses its budget (unless --no-fail). Benches: cli, start, idle,
 * next (the compiled binary, real sandboxed daemon), search, track-change (daemon code in this process over a
 * synthetic 100k-track library), tui (src/tui/bench.ts). docs/performance.md has the budgets and the last results.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { VERSION } from "../src/core/version.ts";
import { runTuiBench } from "../src/tui/bench.ts";
import { binaryInfo } from "./bench/binary.ts";
import { cliStartBench, daemonBench, sandbox } from "./bench/daemon.ts";
import { generate, TRACKS } from "./bench/data.ts";
import { searchBench, trackChangeBench } from "./bench/library.ts";
import { missed, type Result, table, timings } from "./bench/report.ts";

const BENCHES = ["cli", "start", "idle", "next", "search", "track-change", "tui"] as const;
type Bench = (typeof BENCHES)[number];

const { values } = parseArgs({
  options: {
    json: { type: "boolean", default: false },
    binary: { type: "string", default: `dist/wv-${process.platform}-${process.arch}` },
    only: { type: "string" },
    idle: { type: "string", default: "60" },
    "no-fail": { type: "boolean", default: false },
  },
});

const only = values.only?.split(",").map((s) => s.trim()) ?? [...BENCHES];
for (const name of only)
  if (!(BENCHES as readonly string[]).includes(name)) {
    console.error(`unknown bench ${name}; expected some of ${BENCHES.join(", ")}`);
    process.exit(2);
  }
const want = (b: Bench) => only.includes(b);
const idleSeconds = Number(values.idle);
if (!(idleSeconds > 0)) {
  console.error(`--idle takes seconds, got ${values.idle}`);
  process.exit(2);
}
const progress = (msg: string) => console.error(`· ${msg}`);
const repo = resolve(import.meta.dir, "..");
const bin = resolve(repo, values.binary);
const needsBinary = (["cli", "start", "idle", "next"] as const).some(want);
if (needsBinary && !existsSync(bin)) {
  console.error(`${values.binary} doesn't exist; build it with: bun scripts/build.ts`);
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "wv-bench-"));
const results: Result[] = [];
const notes: string[] = [];
let failed = false;
try {
  const binary = needsBinary ? await binaryInfo(bin, join(repo, "src")) : null;
  if (binary?.nixBun)
    notes.push(
      `${values.binary} was built with Nix's Bun: bigger and slower to start than a release build (docs/adr/0001)`,
    );
  if (binary && binary.staleBy > 0)
    notes.push(
      `${values.binary} is older than ${binary.staleBy} source files; rebuild with: bun scripts/build.ts`,
    );

  const dbFile = join(dir, "library.db");
  const lib = (["start", "idle", "next", "search", "track-change"] as const).some(want)
    ? (() => {
        progress(`generating a ${TRACKS.toLocaleString("en")}-track library`);
        // File paths outside the sandbox's library root: the daemon's scan leaves them alone.
        return generate(dbFile, join(dir, "files"));
      })()
    : null;

  if (want("cli")) {
    progress("CLI start");
    results.push(...(await cliStartBench(bin, sandbox(join(dir, "cli")))));
  }
  if (lib && (want("start") || want("idle") || want("next"))) {
    progress(
      `daemon${want("idle") ? ` (idle sampling takes ${idleSeconds} s)` : ""}${want("next") ? ", wv next" : ""}`,
    );
    results.push(
      ...(await daemonBench({
        bin,
        sb: sandbox(join(dir, "daemon")),
        dbFile,
        idleSeconds,
        start: want("start"),
        idle: want("idle"),
        next: want("next"),
      })),
    );
  }
  if (lib && want("search")) {
    progress("local search");
    results.push(...(await searchBench(dbFile, lib)));
  }
  if (lib && want("track-change")) {
    progress("track change");
    results.push(...(await trackChangeBench(dbFile, lib)));
  }
  if (want("tui")) {
    progress("TUI frames");
    const r = await runTuiBench({ print: false });
    const frame = { p50: 8, max: 16 };
    results.push(
      {
        bench: "tui",
        metric: "TUI first frame",
        value: r.firstFrameMs,
        unit: "ms",
        budget: 150,
        note: "cached state, test renderer",
      },
      ...timings("tui", "TUI scroll frame, 100k rows", r.scrollFramesMs, frame),
      ...timings("tui", "TUI view-switch frame", r.viewFramesMs, frame),
      ...timings("tui", "TUI filter typing frame", r.typingFramesMs, frame),
      ...timings("tui", "TUI Zen transition frame", r.zenFramesMs, { p50: 4, max: 16 }),
    );
  }

  const machine = {
    cpu: cpus()[0]?.model.trim() ?? "unknown",
    cores: cpus().length,
    memoryGiB: Math.round(totalmem() / 1024 ** 3),
    os: `${process.platform} ${release()} ${process.arch}`,
    bun: Bun.version,
    wv: VERSION,
  };
  if (values.json) {
    console.log(JSON.stringify({ machine, binary, notes, results }, null, 2));
  } else {
    console.log(
      `wv ${machine.wv} · ${machine.cpu} (${machine.cores} threads, ${machine.memoryGiB} GiB) · ${machine.os} · bun ${machine.bun}`,
    );
    if (binary) console.log(`binary: ${values.binary} (${binary.sizeMiB.toFixed(0)} MiB)`);
    for (const n of notes) console.log(`note: ${n}`);
    console.log(`\n${table(results)}`);
  }
  const misses = results.filter(missed);
  if (misses.length > 0) {
    console.error(`\n${misses.length} over budget: ${misses.map((m) => m.metric).join(", ")}`);
    failed = !values["no-fail"];
  }
} catch (e) {
  console.error(`bench failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  console.error(`sandbox kept for inspection: ${dir}`);
  process.exit(2);
}
rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
