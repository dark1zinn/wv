import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { defaultConfig } from "../../../src/core/config/load.ts";
import type { Config } from "../../../src/core/config/schema.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { type DownloadRunner, DownloadService } from "../../../src/daemon/downloads.ts";
import { openDb } from "../../../src/db/index.ts";
import {
  addOwnedFile,
  downloadCounts,
  getDownload,
  listDownloads,
} from "../../../src/db/repo/downloads.ts";
import { getTracks, type ScannedFile, upsertScannedFile } from "../../../src/db/repo/library.ts";
import { RpcCode, RpcError } from "../../../src/ipc/errors.ts";
import type { Notifications } from "../../../src/ipc/protocol.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import { YtdlpError } from "../../../src/tools/ytdlp.ts";
import type { DownloadDone, DownloadJob } from "../../../src/workers/download.ts";

type Outcome = DownloadDone | Error | "hang";

/** Runs jobs in-process: each job's outcome comes from `decide` (a file is never written). */
class FakeRunner implements DownloadRunner {
  jobs: DownloadJob[] = [];
  canceled: number[] = [];
  running = new Map<number, (e: Error) => void>();
  #pid = 1000;
  constructor(readonly decide: (job: DownloadJob, n: number) => Outcome | Promise<Outcome>) {}

  async run(
    job: DownloadJob,
    on: { progress: (p: never) => void; spawned: (pid: number) => void },
  ): Promise<DownloadDone> {
    this.jobs.push(job);
    on.spawned(++this.#pid);
    const { promise, reject, resolve } = Promise.withResolvers<DownloadDone>();
    this.running.set(job.jobId, reject);
    void Promise.resolve(this.decide(job, this.jobs.length)).then((o) => {
      if (o === "hang") return;
      if (o instanceof Error) reject(o);
      else resolve(o);
    });
    try {
      return await promise;
    } finally {
      this.running.delete(job.jobId);
    }
  }
  cancel(jobId: number) {
    this.canceled.push(jobId);
    this.running.get(jobId)?.(new YtdlpError("canceled", "canceled"));
  }
  async close() {}
}

const done = (job: DownloadJob): DownloadDone => ({
  path: `/music/${job.relPath}`,
  size: 1000,
  mtimeMs: 1,
  quickHash: `h${job.jobId}`,
  bitrate: 128_000,
  gainDb: -6,
});

function setup(o: { tracks?: number; concurrency?: number; config?: (c: Config) => void } = {}) {
  const db = openDb(":memory:", { log: nullLogger });
  const catalog = new Catalog({ db, log: nullLogger, ytmusic: null, now: () => 1 });
  const ids: number[] = [];
  for (let i = 1; i <= (o.tracks ?? 3); i++) {
    const t: ProviderTrack = {
      provider: "spotify",
      id: `sp${i}`,
      title: `Song ${i}`,
      artists: [{ name: "Artist" }],
      durationMs: 200_000,
      album: { id: "al1", name: "Album", artUrl: "https://img.example/al1.jpg", trackNo: i },
    };
    ids.push(catalog.importTrack(t));
  }
  const config = structuredClone(defaultConfig);
  config.downloads.concurrency = o.concurrency ?? 2;
  config.library.embed_lyrics = false;
  o.config?.(config);
  const events: { topic: string; params: unknown }[] = [];
  const dropped: string[] = [];
  return { db, ids, config, events, dropped };
}

function service(
  s: ReturnType<typeof setup>,
  runner: DownloadRunner,
  extra: Partial<ConstructorParameters<typeof DownloadService>[0]> = {},
) {
  return new DownloadService({
    db: s.db,
    log: nullLogger,
    config: s.config,
    libraryRoot: "/music",
    partialDir: "/tmp/wv-test-partial-none",
    artDir: "/tmp/wv-test-art-none",
    resolver: {
      videoCandidates: async (id) => [
        { videoId: `v${id}a`, automatic: true },
        { videoId: `v${id}b`, automatic: true },
      ],
      dropVideo: (v) => s.dropped.push(v),
      confirmVideo: () => {},
    },
    tools: async () => ({
      ytdlp: { bin: "yt-dlp", runtime: { kind: "none" } },
      ffmpeg: "ffmpeg",
      ffprobe: null,
    }),
    runner,
    emit: <T extends keyof Notifications>(topic: T, params: Notifications[T]) =>
      void s.events.push({ topic, params }),
    random: () => 0.5,
    ...extra,
  });
}

const statuses = (db: Database) =>
  listDownloads(db, { status: ["queued", "running", "done", "failed", "canceled"] })
    .sort((a, b) => a.id - b.id)
    .map((r) => r.status);

describe("DownloadService", () => {
  test("enqueue skips tracks with a file or a live job; jobs run, record an owned file and notify", async () => {
    const s = setup({ tracks: 3 });
    s.db
      .query("INSERT INTO local_files (track_id, path, owned) VALUES (?, '/music/mine.flac', 0)")
      .run(s.ids[2]!);
    const runner = new FakeRunner((job) => done(job));
    const svc = service(s, runner);
    const first = svc.enqueue([s.ids[0]!, s.ids[0]!, s.ids[1]!, s.ids[2]!]);
    expect(first.ids).toHaveLength(2);
    expect(first.skipped).toEqual({ downloaded: 1, active: 0 });
    expect(svc.enqueue([s.ids[0]!]).skipped).toEqual({ downloaded: 0, active: 1 });
    await svc.start();
    await svc.idle();
    expect(statuses(s.db)).toEqual(["done", "done"]);
    const files = s.db
      .query<{ track_id: number; owned: number; quick_hash: string }, []>(
        "SELECT track_id, owned, quick_hash FROM local_files WHERE owned = 1 ORDER BY track_id",
      )
      .all();
    expect(files.map((f) => f.track_id)).toEqual([s.ids[0]!, s.ids[1]!]);
    // Template rendered from the canonical track (zero-padded track number) with the job's format.
    expect(runner.jobs[0]?.relPath).toBe("Artist/Album/01 - Song 1.opus");
    expect(runner.jobs[0]?.coverUrl).toBe("https://img.example/al1.jpg");
    expect(s.events.some((e) => e.topic === "library.changed")).toBe(true);
    // Now that it has a file, the track isn't queued again.
    expect(svc.enqueue([s.ids[0]!]).skipped.downloaded).toBe(1);
  });

  test("never runs more than downloads.concurrency jobs at once", async () => {
    const s = setup({ tracks: 5, concurrency: 2 });
    let live = 0;
    let peak = 0;
    const runner = new FakeRunner(async (job) => {
      peak = Math.max(peak, ++live);
      await Bun.sleep(5);
      live--;
      return done(job);
    });
    const svc = service(s, runner);
    await svc.start();
    svc.enqueue(s.ids);
    await svc.idle();
    expect(peak).toBe(2);
    expect(downloadCounts(s.db).done).toBe(5);
  });

  test("an unavailable video moves on to the next candidate and drops the dead automatic link", async () => {
    const s = setup({ tracks: 1 });
    const runner = new FakeRunner((job) =>
      job.videoId.endsWith("a") ? new YtdlpError("unavailable", "Video unavailable") : done(job),
    );
    const svc = service(s, runner);
    await svc.start();
    svc.enqueue(s.ids);
    await svc.idle();
    expect(statuses(s.db)).toEqual(["done"]);
    expect(s.dropped).toEqual([`v${s.ids[0]}a`]);
    expect(getDownload(s.db, 1)?.videoId).toBe(`v${s.ids[0]}b`);
  });

  test("throttling pauses every job without spending attempts", async () => {
    const s = setup({ tracks: 2, concurrency: 1 });
    const runner = new FakeRunner(() => new YtdlpError("rate-limited", "HTTP Error 429"));
    const svc = service(s, runner);
    await svc.start();
    const before = Date.now();
    svc.enqueue(s.ids);
    await svc.idle();
    const rows = listDownloads(s.db, { status: ["queued"] });
    expect(rows).toHaveLength(2);
    // Only the first ran; the second waits behind the same pause.
    expect(runner.jobs).toHaveLength(1);
    expect(rows.every((r) => r.attempts === 0)).toBe(true);
    const first = getDownload(s.db, 1)!;
    expect(first.nextAt).toBeGreaterThanOrEqual(before + 1000);
    expect(first.error).toContain("429");
    expect(s.events.filter((e) => e.topic === "toast")).toHaveLength(1);
    await svc.close();
  });

  test("a failure another attempt can fix is retried up to 3 attempts, then the job fails", async () => {
    const s = setup({ tracks: 1 });
    let now = 1_000_000;
    const runner = new FakeRunner(() => new YtdlpError("timeout", "yt-dlp timed out"));
    const svc = service(s, runner, { now: () => now });
    await svc.start();
    svc.enqueue(s.ids);
    for (let i = 0; i < 5 && getDownload(s.db, 1)?.status !== "failed"; i++) {
      await svc.idle();
      now += 60 * 60_000;
      svc.retry([]); // no-op call that pumps the queue
    }
    const row = getDownload(s.db, 1)!;
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(3);
    expect(runner.jobs).toHaveLength(3);
  });

  test("a missing match fails at once", async () => {
    const s = setup({ tracks: 1 });
    const runner = new FakeRunner((job) => done(job));
    const svc = service(s, runner, {
      resolver: {
        videoCandidates: async () => {
          throw new RpcError(RpcCode.NOT_FOUND, "no confident YouTube Music match");
        },
        dropVideo: () => {},
        confirmVideo: () => {},
      },
    });
    await svc.start();
    svc.enqueue(s.ids);
    await svc.idle();
    expect(getDownload(s.db, 1)).toEqual(
      expect.objectContaining({
        status: "failed",
        attempts: 1,
        error: "no confident YouTube Music match",
      }),
    );
  });

  test("cancel stops a running job and it stays canceled; retry queues it again", async () => {
    const s = setup({ tracks: 1 });
    const runner = new FakeRunner((job, n) => (n === 1 ? "hang" : done(job)));
    const svc = service(s, runner);
    await svc.start();
    svc.enqueue(s.ids);
    await Bun.sleep(5);
    expect(svc.cancel(null).changed).toBe(1);
    await svc.idle();
    expect(runner.canceled).toEqual([1]);
    expect(statuses(s.db)).toEqual(["canceled"]);
    expect(svc.retry([1]).changed).toBe(1);
    await svc.idle();
    expect(statuses(s.db)).toEqual(["done"]);
  });

  test("closing puts running jobs back in the queue with their attempt refunded", async () => {
    const s = setup({ tracks: 1 });
    const runner = new FakeRunner(() => "hang");
    const svc = service(s, runner);
    await svc.start();
    svc.enqueue(s.ids);
    await Bun.sleep(5);
    await svc.close();
    expect(getDownload(s.db, 1)).toEqual(
      expect.objectContaining({ status: "queued", attempts: 0, pid: null }),
    );
  });

  test("a 100-track queue resumes after the daemon dies mid-way: every track ends with exactly one file", async () => {
    const s = setup({ tracks: 100, concurrency: 2 });
    // First daemon: completes jobs until it "dies" (its runner stops answering; nothing is cleaned up).
    let dead = false;
    let finished = 0;
    const first = new FakeRunner(async (job) => {
      await Bun.sleep(1);
      if (dead || ++finished > 40) {
        dead = true;
        return "hang";
      }
      return done(job);
    });
    const a = service(s, first);
    await a.start();
    a.enqueue(s.ids);
    while (!dead) await Bun.sleep(2);
    await Bun.sleep(10);
    const counts = downloadCounts(s.db);
    expect(counts.done).toBe(40);
    expect(counts.running).toBe(2);
    const orphanPids = listDownloads(s.db, { status: ["running"] }).map((r) => r.pid);
    expect(orphanPids.every((p) => typeof p === "number")).toBe(true);

    // Second daemon on the same database: stops the orphaned yt-dlps, then finishes the rest.
    const killed: number[] = [];
    const second = new FakeRunner((job) => done(job));
    const b = service(s, second, { killOrphan: async (pid) => void killed.push(pid) });
    await b.start();
    await b.idle();
    expect(killed.sort()).toEqual((orphanPids as number[]).sort());
    expect(downloadCounts(s.db)).toEqual({
      queued: 0,
      running: 0,
      done: 100,
      failed: 0,
      canceled: 0,
    });
    const perTrack = s.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM local_files WHERE owned = 1 GROUP BY track_id",
      )
      .all();
    expect(perTrack).toHaveLength(100);
    expect(perTrack.every((r) => r.n === 1)).toBe(true);
    // The interrupted jobs weren't charged an attempt for the crash.
    expect(listDownloads(s.db, { status: ["done"] }).every((r) => r.attempts === 1)).toBe(true);
  });

  test("a scan never rewrites a downloaded track, and a scan that got there first loses its track", () => {
    const s = setup({ tracks: 1 });
    const canonical = s.ids[0]!;
    const scanned = (title: string): ScannedFile => ({
      path: "/music/Artist/Album/01 - Song 1.opus",
      size: 1000,
      mtimeMs: 5,
      quickHash: "h",
      format: "opus",
      bitrate: 128_000,
      durationMs: 200_000,
      title,
      artists: ["Someone Else"],
      album: "Other Album",
      albumArtist: null,
      year: null,
      trackNo: null,
      discNo: null,
      isrc: null,
      rgTrackGain: null,
    });
    // The scan's watcher reached the new file before the download was recorded: it made its own track.
    const stray = upsertScannedFile(s.db, scanned("Song 1"), 1);
    expect(stray).not.toBe(canonical);
    addOwnedFile(s.db, {
      trackId: canonical,
      path: "/music/Artist/Album/01 - Song 1.opus",
      format: "opus",
      bitrate: 128_000,
      size: 1000,
      mtimeMs: 5,
      quickHash: "h",
      rgTrackGain: -6,
    });
    expect(getTracks(s.db, [stray])).toEqual([]);
    // A full rescan with different tags refreshes the file, not the canonical track or its album art.
    expect(upsertScannedFile(s.db, scanned("Edited Title"), 2)).toBe(canonical);
    expect(getTracks(s.db, [canonical])[0]).toMatchObject({
      title: "Song 1",
      artists: ["Artist"],
      album: "Album",
    });
    const art = s.db
      .query<{ art_url: string }, [number]>(
        "SELECT a.art_url FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.id = ?",
      )
      .get(canonical);
    expect(art?.art_url).toBe("https://img.example/al1.jpg");
  });

  test("auto_download_liked queues liked tracks without a file or an earlier job", async () => {
    const s = setup({ tracks: 3, config: (c) => (c.library.auto_download_liked = true) });
    for (const id of s.ids.slice(0, 2))
      s.db
        .query("INSERT INTO likes (track_id, provider, liked_at) VALUES (?, 'spotify', 1)")
        .run(id);
    const runner = new FakeRunner(() => new RpcError(RpcCode.NOT_FOUND, "no match"));
    const svc = service(s, runner);
    await svc.start();
    expect(svc.enqueueLiked()).toBe(2);
    await svc.idle();
    // Failed ones aren't queued again on every pull.
    expect(svc.enqueueLiked()).toBe(0);
  });
});
