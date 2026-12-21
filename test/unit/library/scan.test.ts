import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nullLogger } from "../../../src/core/log.ts";
import { Library } from "../../../src/daemon/library.ts";
import { openDb } from "../../../src/db/index.ts";
import {
  albumTrackIds,
  getTracks,
  libraryStats,
  searchLocal,
} from "../../../src/db/repo/library.ts";

const ffmpeg = Bun.which("ffmpeg");
const ffprobe = Bun.which("ffprobe");

interface Gen {
  rel: string;
  codec: "libopus" | "libmp3lame";
  meta: Record<string, string>;
}

const FILES: Gen[] = [
  {
    rel: "Queen/A Night at the Opera/11 Bohemian.opus",
    codec: "libopus",
    meta: {
      title: "Bohemian Rhapsody",
      artist: "Queen",
      album: "A Night at the Opera",
      track: "11/12",
      date: "1975-11-21",
    },
  },
  {
    rel: "Queen/A Night at the Opera/09 Love.opus",
    codec: "libopus",
    meta: { title: "Love of My Life", artist: "Queen", album: "A Night at the Opera", track: "9" },
  },
  {
    rel: "Adele/25/hello.mp3",
    codec: "libmp3lame",
    meta: { title: "Hello", artist: "Adele feat. Nobody", album: "25", track: "1", date: "2015" },
  },
  { rel: "Beyonce/halo.opus", codec: "libopus", meta: { title: "Halo", artist: "Beyoncé" } },
  {
    rel: "Depeche Mode/halo.opus",
    codec: "libopus",
    meta: { title: "Halo", artist: "Depeche Mode" },
  },
  { rel: "Untagged Artist/Some Album/My Untagged Song.opus", codec: "libopus", meta: {} },
  { rel: ".hidden/ignored.opus", codec: "libopus", meta: { title: "Hidden" } },
];

async function generate(root: string, g: Gen, i: number): Promise<void> {
  const out = join(root, g.rel);
  mkdirSync(dirname(out), { recursive: true });
  const meta = Object.entries(g.meta).flatMap(([k, val]) => ["-metadata", `${k}=${val}`]);
  const proc = Bun.spawn(
    [
      ffmpeg!,
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=f=${300 + 50 * i}:d=1`,
      "-map_metadata",
      "-1",
      ...meta,
      "-c:a",
      g.codec,
      out,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if ((await proc.exited) !== 0) throw new Error(await proc.stderr.text());
}

describe.skipIf(!ffmpeg || !ffprobe)("Library scan (ffmpeg)", () => {
  let dir: string;
  let root: string;
  let dbFile: string;
  let lib: Library;
  let conn: Database | undefined;
  const db = () => (conn ??= openDb(dbFile, { log: nullLogger }));

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wv-scan-"));
    root = join(dir, "Music");
    dbFile = join(dir, "data", "wv.db");
    await Promise.all(FILES.map((g, i) => generate(root, g, i)));
    writeFileSync(join(root, "broken.mp3"), "this is not audio");
    writeFileSync(join(root, "notes.txt"), "ignored");
    lib = new Library({ dbFile, root, ffprobePath: ffprobe!, log: nullLogger });
  }, 30_000);

  afterAll(async () => {
    await lib.close();
    conn?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("first scan indexes tagged, untagged and failing files", async () => {
    const progress: { scanned: number; total: number }[] = [];
    const r = await lib.scan({ onProgress: (p) => progress.push(p) });
    expect(r).toMatchObject({ added: 6, updated: 0, removed: 0, unchanged: 0 });
    expect(r.errors.map((e) => e.path)).toEqual([join(root, "broken.mp3")]);
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(progress.at(-1)).toEqual({ scanned: 7, total: 7 });
    expect(libraryStats(db())).toMatchObject({ tracks: 6, files: 6, albums: 5 });
  }, 30_000);

  test("track views carry tags, with folder fallbacks for untagged files", () => {
    const d = db();
    const boh = searchLocal(d, "bohemian rhapsody", { kinds: ["track"] })[0]!;
    expect(boh.score).toBeGreaterThanOrEqual(0.9);
    expect(boh.track).toMatchObject({
      title: "Bohemian Rhapsody",
      artists: ["Queen"],
      album: "A Night at the Opera",
      albumArtist: "Queen",
      year: 1975,
      trackNo: 11,
      discNo: null,
      format: "opus",
      path: join(root, "Queen/A Night at the Opera/11 Bohemian.opus"),
    });
    expect(boh.track!.durationMs).toBeGreaterThan(900);
    expect(boh.track!.durationMs).toBeLessThan(1200);

    const hello = searchLocal(d, "adele hello", { kinds: ["track"] })[0]!;
    expect(hello.track).toMatchObject({
      title: "Hello",
      artists: ["Adele", "Nobody"],
      format: "mp3",
    });
    expect(hello.track!.bitrate).toBeGreaterThan(0);

    const untagged = searchLocal(d, "my untagged song", { kinds: ["track"] })[0]!;
    expect(untagged.track).toMatchObject({
      title: "My Untagged Song",
      artists: ["Untagged Artist"],
      album: "Some Album",
    });
    expect(searchLocal(d, "hidden")).toEqual([]);
  });

  test("ambiguous titles score close; album order follows track numbers", () => {
    const d = db();
    const halo = searchLocal(d, "halo", { kinds: ["track"] });
    expect(halo).toHaveLength(2);
    expect(halo[0]!.score - halo[1]!.score).toBeLessThan(0.08);
    const opera = searchLocal(d, "a night at the opera", { kinds: ["album"] })[0]!;
    expect(opera.kind).toBe("album");
    expect(getTracks(d, albumTrackIds(d, opera.id)).map((t) => t.title)).toEqual([
      "Love of My Life",
      "Bohemian Rhapsody",
    ]);
  });

  test("incremental rescan skips unchanged files; concurrent calls share one run", async () => {
    const [a, b] = await Promise.all([lib.scan(), lib.scan()]);
    expect(a).toBe(b);
    expect(a).toMatchObject({ added: 0, updated: 0, removed: 0, unchanged: 6 });
  }, 30_000);

  test("a renamed file keeps its track", async () => {
    const before = searchLocal(db(), "adele hello", { kinds: ["track"] })[0]!;
    const to = join(root, "Adele/25/01 Hello.mp3");
    renameSync(join(root, "Adele/25/hello.mp3"), to);
    const r = await lib.scan();
    expect(r).toMatchObject({ added: 0, updated: 1, removed: 0, unchanged: 5 });
    const after = getTracks(db(), [before.id])[0];
    expect(after?.path).toBe(to);
    expect(libraryStats(db()).files).toBe(6);
  }, 30_000);

  test("a deleted file removes its track", async () => {
    const d = db();
    const halo = searchLocal(d, "depeche mode halo", { kinds: ["track"] })[0]!;
    rmSync(join(root, "Depeche Mode"), { recursive: true });
    const r = await lib.scan();
    expect(r).toMatchObject({ added: 0, updated: 0, removed: 1, unchanged: 5 });
    expect(getTracks(d, [halo.id])).toEqual([]);
    expect(searchLocal(d, "depeche mode", { kinds: ["artist"] })).toEqual([]);
    expect(libraryStats(d)).toMatchObject({ tracks: 5, files: 5 });
  }, 30_000);

  test("a full scan re-reads every file", async () => {
    const r = await lib.scan({ full: true });
    expect(r).toMatchObject({ added: 0, updated: 5, removed: 0, unchanged: 0 });
    expect(libraryStats(db()).tracks).toBe(5);
  }, 30_000);

  test("a missing root scans nothing and removes nothing", async () => {
    const missing = new Library({
      dbFile,
      root: join(dir, "nope"),
      ffprobePath: ffprobe!,
      log: nullLogger,
    });
    expect(await missing.scan()).toMatchObject({
      added: 0,
      updated: 0,
      removed: 0,
      unchanged: 0,
      errors: [],
    });
    missing.watch(() => {});
    await missing.close();
    expect(libraryStats(db()).tracks).toBe(5);
  });
});
