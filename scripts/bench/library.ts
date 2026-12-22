import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { defaultConfig } from "../../src/core/config/load.ts";
import { nullLogger } from "../../src/core/log.ts";
import { Catalog } from "../../src/daemon/catalog.ts";
import { Player } from "../../src/daemon/player.ts";
import { Resolver } from "../../src/daemon/resolve.ts";
import { search } from "../../src/daemon/search.ts";
import type { StreamSource } from "../../src/daemon/streams.ts";
import { openDb } from "../../src/db/index.ts";
import { getTracks } from "../../src/db/repo/library.ts";
import type { LoadOptions } from "../../src/daemon/engine/types.ts";
import type { Playable } from "../../src/providers/types.ts";
import { STREAM_FORMAT } from "../../src/tools/ytdlp.ts";
import { FakeEngine } from "../../test/fakes/engine.ts";
import type { SyntheticLibrary } from "./data.ts";
import { type Result, timings } from "./report.ts";

/** Daemon-side work measured in this process against the synthetic library (no socket, no mpv). */

const SEARCH_ROUNDS = 5;
const SEARCH_BUDGET_MS = 20;
const CHANGE_RUNS = 60;
const CHANGE_WARMUP = 5;

/** `library.search` as the daemon answers it, local only (YouTube Music disabled). */
export async function searchBench(dbFile: string, lib: SyntheticLibrary): Promise<Result[]> {
  const db = openDb(dbFile, { log: nullLogger });
  try {
    const deps = { db, log: nullLogger, ytmusic: null };
    const run = (q: string) => search(deps, { q, limit: 20, providers: ["local"] });
    // Warm the prepared statements and SQLite's page cache, as a running daemon has them.
    for (const q of lib.queries) await run(q);
    const all: number[] = [];
    let slowest = { q: "", ms: 0 };
    for (let r = 0; r < SEARCH_ROUNDS; r++) {
      for (const q of lib.queries) {
        const t = performance.now();
        await run(q);
        const ms = performance.now() - t;
        all.push(ms);
        if (ms > slowest.ms) slowest = { q, ms };
      }
    }
    return timings(
      "search",
      "local search, 100k tracks",
      all,
      { p95: SEARCH_BUDGET_MS },
      `slowest query: "${slowest.q}"`,
    );
  } finally {
    db.close();
  }
}

/** Records when the player handed the engine a new item. */
class TimedEngine extends FakeEngine {
  loadedAt = 0;
  override async load(item: Playable, opts?: LoadOptions) {
    this.loadedAt = performance.now();
    await super.load(item, opts);
  }
}

/** A stream source that must not be reached: every queued track has a fresh cached URL. */
const noResolve: StreamSource = {
  format: STREAM_FORMAT,
  resolve: () => Promise.reject(new Error("bench: a cached URL was expected")),
};

/**
 * `player.next` until the engine got the load, as the daemon runs it (real Resolver, Catalog and database file;
 * fake engine). The local queue's files are created empty so the resolver's existence check is the real one.
 */
export async function trackChangeBench(dbFile: string, lib: SyntheticLibrary): Promise<Result[]> {
  const db = openDb(dbFile, { log: nullLogger });
  try {
    for (const t of getTracks(db, lib.localQueue)) {
      if (!t.path || existsSync(t.path)) continue;
      mkdirSync(dirname(t.path), { recursive: true });
      writeFileSync(t.path, "");
    }
    const engine = new TimedEngine();
    const player = new Player({
      db,
      log: nullLogger,
      playback: { ...defaultConfig.playback, autoplay: false },
      resolver: new Resolver({
        db,
        log: nullLogger,
        sources: () => ["local", "ytmusic"],
        ytmusic: null,
        streams: noResolve,
      }),
      catalog: new Catalog({ db, log: nullLogger, ytmusic: null }),
      engineFactory: () => engine,
      emit: () => {},
    });
    const measure = async (queue: number[]) => {
      await player.play({ trackIds: queue });
      await player.repeat({ mode: "all" });
      const samples: number[] = [];
      for (let i = 0; i < CHANGE_WARMUP + CHANGE_RUNS; i++) {
        const t = performance.now();
        await player.next();
        if (i >= CHANGE_WARMUP) samples.push(engine.loadedAt - t);
        // Let the prefetch and state handlers the change started run, as they would between key presses.
        await Bun.sleep(1);
      }
      return samples;
    };
    const local = await measure(lib.localQueue);
    const cached = await measure(lib.streamQueue);
    await player.shutdown();
    return [
      ...timings("track-change", "track change, local", local, { p95: 150 }),
      ...timings("track-change", "track change, cached URL", cached, { p95: 400 }),
    ];
  } finally {
    db.close();
  }
}
