import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { openDb } from "../../../src/db/index.ts";
import {
  albumTrackIds,
  artistTrackIds,
  getTracks,
  libraryStats,
  pruneOrphans,
  removeLocalFile,
  type ScannedFile,
  searchLocal,
  upsertScannedFile,
} from "../../../src/db/repo/library.ts";

let db: Database;
let n = 0;

function file(over: Partial<ScannedFile>): ScannedFile {
  n++;
  return {
    path: `/music/${n}.opus`,
    size: 1000 + n,
    mtimeMs: 1_700_000_000_000 + n,
    quickHash: `hash${n}`,
    format: "opus",
    bitrate: 128_000,
    durationMs: 200_000,
    title: `Track ${n}`,
    artists: [],
    album: null,
    albumArtist: null,
    year: null,
    trackNo: null,
    discNo: null,
    isrc: null,
    rgTrackGain: null,
    ...over,
  };
}

const add = (over: Partial<ScannedFile>) => upsertScannedFile(db, file(over), 1);

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  n = 0;
});

describe("upsertScannedFile / getTracks", () => {
  test("builds the track view and reuses artists and albums", () => {
    const a = add({
      title: "Get Lucky",
      artists: ["Daft Punk", "Pharrell Williams"],
      album: "Random Access Memories",
      year: 2013,
      trackNo: 8,
      discNo: 1,
    });
    const b = add({
      title: "Lose Yourself to Dance",
      artists: ["daft punk"],
      album: "Random Access Memories",
    });
    const [ta, tb] = getTracks(db, [b, 999, a]);
    expect(getTracks(db, [b, 999, a]).map((t) => t.id)).toEqual([b, a]);
    expect(tb).toEqual({
      id: a,
      title: "Get Lucky",
      artists: ["Daft Punk", "Pharrell Williams"],
      album: "Random Access Memories",
      albumId: ta!.albumId,
      albumArtist: "Daft Punk",
      year: 2013,
      trackNo: 8,
      discNo: 1,
      durationMs: 200_000,
      isrc: null,
      path: "/music/1.opus",
      format: "opus",
      bitrate: 128_000,
    });
    expect(ta!.artists).toEqual(["Daft Punk"]);
    expect(ta!.albumId).toBe(tb!.albumId);
    expect(libraryStats(db)).toEqual({
      tracks: 2,
      albums: 1,
      artists: 2,
      files: 2,
      totalDurationMs: 400_000,
      totalBytes: 1001 + 1002,
    });
  });

  test("re-upserting the same path updates the track and its FTS row in place", () => {
    const f = file({ title: "Old Name", artists: ["X"] });
    const id = upsertScannedFile(db, f, 1);
    expect(upsertScannedFile(db, { ...f, title: "New Name", artists: ["Y"] }, 2)).toBe(id);
    expect(getTracks(db, [id])[0]).toMatchObject({ title: "New Name", artists: ["Y"] });
    expect(searchLocal(db, "old", { kinds: ["track"] })).toEqual([]);
    expect(searchLocal(db, "new name")[0]?.id).toBe(id);
    pruneOrphans(db);
    expect(libraryStats(db).artists).toBe(1);
  });
});

describe("searchLocal", () => {
  test("exact title and artist+title put the track first", () => {
    const hello = add({ title: "Hello", artists: ["Adele"], album: "25" });
    add({ title: "Hello World", artists: ["Someone"] });
    add({ title: "Hello (Remix)", artists: ["Adele"] });
    add({ title: "Rolling in the Deep", artists: ["Adele"] });

    const byTitle = searchLocal(db, "hello", { kinds: ["track"] });
    expect(byTitle[0]?.id).toBe(hello);
    expect(byTitle[0]?.score).toBeGreaterThanOrEqual(0.9);
    expect(byTitle[0]!.score - byTitle[1]!.score).toBeGreaterThanOrEqual(0.08);
    expect(byTitle[0]?.track?.title).toBe("Hello");

    const both = searchLocal(db, "adele hello", { kinds: ["track"] });
    expect(both[0]?.id).toBe(hello);
    expect(both[0]?.score).toBeGreaterThanOrEqual(0.9);
    expect(both[0]!.score - both[1]!.score).toBeGreaterThanOrEqual(0.08);
    expect(searchLocal(db, "Hello Adele", { kinds: ["track"] })[0]?.id).toBe(hello);
  });

  test("same title by two artists is ambiguous; adding the artist disambiguates", () => {
    const a = add({ title: "Halo", artists: ["Beyoncé"] });
    const b = add({ title: "Halo", artists: ["Depeche Mode"] });
    const hits = searchLocal(db, "halo", { kinds: ["track"] });
    expect(hits.map((h) => h.id).sort()).toEqual([a, b]);
    expect(hits[0]!.score - hits[1]!.score).toBeLessThan(0.08);
    const exact = searchLocal(db, "beyonce halo", { kinds: ["track"] });
    expect(exact[0]?.id).toBe(a);
    expect(exact[0]!.score - (exact[1]?.score ?? 0)).toBeGreaterThanOrEqual(0.08);
  });

  test("prefixes, typos, non-Latin text, album and artist hits", () => {
    const boh = add({
      title: "Bohemian Rhapsody",
      artists: ["Queen"],
      album: "A Night at the Opera",
    });
    add({ title: "群青日和", artists: ["東京事変"], album: "教育" });
    expect(searchLocal(db, "boh rhap")[0]?.id).toBe(boh);
    expect(searchLocal(db, "bohemian rapsody", { kinds: ["track"] })[0]?.id).toBe(boh);
    expect(searchLocal(db, "群青日和")[0]).toMatchObject({ kind: "track", score: 1 });

    const artist = searchLocal(db, "queen")[0];
    expect(artist).toMatchObject({ kind: "artist", label: "Queen", score: 1 });
    const album = searchLocal(db, "night at the opera", { kinds: ["album"] });
    expect(album[0]).toMatchObject({ kind: "album", label: "Queen — A Night at the Opera" });
    expect(album[0]!.score).toBeGreaterThanOrEqual(0.9);
    expect(searchLocal(db, "   ")).toEqual([]);
    expect(searchLocal(db, "zzzz")).toEqual([]);
  });

  test("limit and kinds", () => {
    for (let i = 0; i < 30; i++) add({ title: `Song ${i}`, artists: ["Band"] });
    expect(searchLocal(db, "song", { limit: 5 })).toHaveLength(5);
    expect(searchLocal(db, "band", { kinds: ["artist"] }).map((h) => h.kind)).toEqual(["artist"]);
  });
});

describe("ordering", () => {
  test("album tracks by disc, track, title; artist tracks by album year", () => {
    const t3 = add({
      title: "C",
      artists: ["Band"],
      album: "Later",
      year: 2010,
      trackNo: 1,
      discNo: 2,
    });
    const t2 = add({
      title: "B",
      artists: ["Band"],
      album: "Later",
      year: 2010,
      trackNo: 2,
      discNo: 1,
    });
    const t1 = add({
      title: "A",
      artists: ["Band"],
      album: "Later",
      year: 2010,
      trackNo: 1,
      discNo: 1,
    });
    const t0 = add({ title: "Z", artists: ["Band"], album: "Earlier", year: 1999, trackNo: 1 });
    const guest = add({ title: "Guest", artists: ["Other", "Band"], album: "Theirs", year: 2020 });
    const loose = add({ title: "Loose", artists: ["Band"] });
    const albumId = getTracks(db, [t1])[0]!.albumId!;
    expect(albumTrackIds(db, albumId)).toEqual([t1, t2, t3]);
    const band = searchLocal(db, "band", { kinds: ["artist"] })[0]!.id;
    expect(artistTrackIds(db, band)).toEqual([t0, t1, t2, t3, guest, loose]);
  });
});

describe("removeLocalFile", () => {
  test("deletes the track unless something else references it", () => {
    const kept = add({ title: "Liked", artists: ["A"], album: "X" });
    const gone = add({ title: "Gone", artists: ["B"], album: "Y" });
    db.run("INSERT INTO likes (track_id, provider, liked_at) VALUES (?, 'local', 1)", [kept]);
    expect(removeLocalFile(db, "/music/1.opus")).toBe(false);
    expect(removeLocalFile(db, "/music/2.opus")).toBe(true);
    pruneOrphans(db);
    expect(getTracks(db, [kept, gone]).map((t) => t.id)).toEqual([kept]);
    expect(getTracks(db, [kept])[0]?.path).toBeNull();
    expect(searchLocal(db, "gone")).toEqual([]);
    expect(libraryStats(db)).toMatchObject({ tracks: 1, albums: 1, artists: 1, files: 0 });
  });
});
