import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import {
  libraryAlbums,
  libraryArtists,
  libraryTracks,
  UI_VALUE_MAX_BYTES,
  uiGet,
  uiSet,
} from "../../../src/daemon/browse.ts";
import { groupPage, playlists } from "../../../src/daemon/accounts.ts";
import { trackInfo } from "../../../src/daemon/trackinfo.ts";
import { openDb } from "../../../src/db/index.ts";
import { createGroup, raiseIssue } from "../../../src/db/repo/groups.ts";
import { kvSet } from "../../../src/db/repo/kv.ts";
import {
  getTracks,
  insertProviderTrack,
  type ScannedFile,
  upsertScannedFile,
} from "../../../src/db/repo/library.ts";
import { upsertLink } from "../../../src/db/repo/links.ts";
import {
  replaceLikes,
  replacePlaylistItems,
  replacePlaylists,
} from "../../../src/db/repo/playlists.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";
import type { Resolution } from "../../../src/daemon/resolve.ts";

let db: Database;

function file(f: Partial<ScannedFile> & { path: string; title: string }): number {
  return upsertScannedFile(
    db,
    {
      size: 1,
      mtimeMs: 0,
      quickHash: f.path,
      format: "flac",
      bitrate: 900_000,
      durationMs: 180_000,
      artists: ["Artist"],
      album: null,
      albumArtist: null,
      year: null,
      trackNo: null,
      discNo: null,
      isrc: null,
      rgTrackGain: null,
      ...f,
    },
    0,
  );
}

function streamed(
  id: string,
  title: string,
  artist: string,
  link: { method: "exact" | "matcher"; confidence: number } = { method: "exact", confidence: 1 },
): number {
  return db.transaction(() => {
    const trackId = insertProviderTrack(
      db,
      { provider: "ytmusic", id, title, artists: [{ name: artist }], durationMs: 200_000 },
      0,
    );
    upsertLink(
      db,
      {
        trackId,
        provider: "ytmusic",
        externalId: id,
        kind: "song",
        ...link,
      },
      0,
    );
    return trackId;
  })();
}

const titles = (r: { items: { track: { title: string } }[] }) => r.items.map((i) => i.track.title);

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
});

describe("track badges", () => {
  test("services, local file, likes and the matcher's confidence, in one batch", () => {
    file({ path: "/m/a.flac", title: "A" });
    const both = streamed("v1", "B", "Artist");
    upsertLink(
      db,
      {
        trackId: both,
        provider: "spotify",
        externalId: "s1",
        kind: null,
        method: "exact",
        confidence: 1,
      },
      0,
    );
    const matched = file({ path: "/m/c.flac", title: "C" });
    const guessed = streamed("v2", "D", "Artist", { method: "matcher", confidence: 0.6 });
    upsertLink(
      db,
      {
        trackId: matched,
        provider: "ytmusic",
        externalId: "v3",
        kind: "song",
        method: "matcher",
        confidence: 0.8,
      },
      0,
    );
    replaceLikes(db, "ytmusic", [{ trackId: both, likedAt: 5 }]);
    replaceLikes(db, "spotify", [{ trackId: both, likedAt: 6 }]);

    const page = libraryTracks(db, { view: "local", offset: 0, limit: 10 });
    expect(page.items.map((i) => [i.track.title, i.track.services, i.track.local])).toEqual([
      ["A", [], true],
      ["C", ["ytmusic"], true],
    ]);
    // A local file plays as itself: no match confidence even with a matcher link.
    expect(page.items[1]!.track.confidence).toBeNull();

    const [b, d] = getTracks(db, [both, guessed]).map((t) => trackInfo(db, t));
    expect(b).toMatchObject({
      services: ["spotify", "ytmusic"],
      liked: ["spotify", "ytmusic"],
      local: false,
      confidence: null,
    });
    // B streams from an exact link; D from a matcher guess.
    expect(d).toMatchObject({ services: ["ytmusic"], liked: [], confidence: 0.6 });
  });

  test("the loaded track's resolution decides source, flag and confidence", () => {
    const id = streamed("v1", "B", "Artist");
    const res: Resolution = {
      item: { kind: "url", url: "https://x" },
      source: "ytmusic",
      confidence: 0.62,
      flagged: true,
    };
    expect(trackInfo(db, getTracks(db, [id])[0]!, res)).toMatchObject({
      source: "ytmusic",
      flagged: true,
      confidence: 0.62,
    });
  });
});

describe("library.tracks / albums / artists", () => {
  function catalog() {
    const ids = {
      b2: file({
        path: "/m/b2",
        title: "Beta Two",
        artists: ["Beta"],
        album: "Second",
        albumArtist: "Beta",
        year: 2010,
        trackNo: 2,
        discNo: 1,
      }),
      b1: file({
        path: "/m/b1",
        title: "Beta One",
        artists: ["Beta", "Gamma"],
        album: "Second",
        albumArtist: "Beta",
        year: 2010,
        trackNo: 1,
        discNo: 1,
      }),
      bOld: file({
        path: "/m/b0",
        title: "Beta Old",
        artists: ["Beta"],
        album: "First",
        albumArtist: "Beta",
        year: 2001,
        trackNo: 1,
      }),
      a: file({
        path: "/m/a",
        title: "Alpha",
        artists: ["Alpha"],
        album: "Zed",
        albumArtist: "Alpha",
        year: 2020,
        trackNo: 1,
      }),
    };
    const remote = streamed("v9", "Remote", "Beta");
    return { ...ids, remote };
  }

  test("local lists tracks with a file by artist, album, disc, track", () => {
    catalog();
    const page = libraryTracks(db, { view: "local", offset: 0, limit: 10 });
    expect(titles(page)).toEqual(["Alpha", "Beta Old", "Beta One", "Beta Two"]);
    expect(page.total).toBe(4);
    expect(page.items.every((i) => i.likedAt === null)).toBe(true);
    const second = libraryTracks(db, { view: "local", offset: 2, limit: 1 });
    expect(second).toMatchObject({ total: 4, items: [{ index: 2, track: { title: "Beta One" } }] });
  });

  test("album lists in track order; artist by album year then track; unknown ids are NOT_FOUND", () => {
    const ids = catalog();
    const albumId = db
      .query<{ album_id: number }, [number]>("SELECT album_id FROM tracks WHERE id = ?")
      .get(ids.b1)!.album_id;
    expect(titles(libraryTracks(db, { view: "album", id: albumId, offset: 0, limit: 10 }))).toEqual(
      ["Beta One", "Beta Two"],
    );
    const beta = db.query<{ id: number }, []>("SELECT id FROM artists WHERE name = 'Beta'").get()!
      .id;
    const page = libraryTracks(db, { view: "artist", id: beta, offset: 0, limit: 10 });
    expect(titles(page)).toEqual(["Beta Old", "Beta One", "Beta Two", "Remote"]);
    expect(() => libraryTracks(db, { view: "album", id: 999, offset: 0, limit: 10 })).toThrow(
      expect.objectContaining({ code: RpcCode.NOT_FOUND }),
    );
  });

  test("liked keeps its likedAt and newest-first order", () => {
    const ids = catalog();
    replaceLikes(db, "ytmusic", [
      { trackId: ids.a, likedAt: 10 },
      { trackId: ids.remote, likedAt: 20 },
    ]);
    const page = libraryTracks(db, { view: "liked", offset: 0, limit: 10 });
    expect(page.items.map((i) => [i.track.title, i.likedAt, i.track.liked])).toEqual([
      ["Remote", 20, ["ytmusic"]],
      ["Alpha", 10, ["ytmusic"]],
    ]);
  });

  test("albums by album artist then title with track counts; artists by name with credited tracks", () => {
    catalog();
    const albums = libraryAlbums(db, { offset: 0, limit: 10 });
    expect(albums.items.map((a) => [a.artist, a.title, a.year, a.trackCount])).toEqual([
      ["Alpha", "Zed", 2020, 1],
      ["Beta", "First", 2001, 1],
      ["Beta", "Second", 2010, 2],
    ]);
    expect(albums.total).toBe(3);
    const artists = libraryArtists(db, { offset: 0, limit: 10 });
    expect(artists.items.map((a) => [a.name, a.trackCount])).toEqual([
      ["Alpha", 1],
      ["Beta", 4],
      ["Gamma", 1],
    ]);
    expect(libraryArtists(db, { offset: 1, limit: 1 })).toMatchObject({
      total: 3,
      items: [{ name: "Beta" }],
    });
  });
});

describe("playlists", () => {
  test("carry their open sync issue count", () => {
    const [p] = replacePlaylists(db, "ytmusic", "ytmusic", [
      { provider: "ytmusic", id: "PL1", name: "Mix", writable: true },
    ]);
    const issue = { kind: "unmatched", service: "ytmusic", trackId: 1, detail: null } as const;
    raiseIssue(db, { ...issue, playlistId: p!.id }, 0);
    raiseIssue(db, { ...issue, trackId: 2, playlistId: p!.id }, 0);
    raiseIssue(db, { ...issue, trackId: 3, playlistId: null }, 0);
    db.run("UPDATE sync_issues SET resolved_at = 1 WHERE track_id = 2");
    expect(playlists(db).playlists.map((x) => x.issues)).toEqual([1]);
  });

  test("a group page is the members' deduped union, the primary's order first", () => {
    const [a, b, c] = ["A", "B", "C"].map((t) => file({ path: `/m/${t}.flac`, title: t }));
    const [sp] = replacePlaylists(db, "spotify", "spotify-web", [
      { provider: "spotify", id: "S1", name: "Mix", writable: true },
    ]);
    const [yt] = replacePlaylists(db, "ytmusic", "ytmusic", [
      { provider: "ytmusic", id: "Y1", name: "Mix", writable: true },
    ]);
    const item = (trackId: number) => ({
      trackId,
      externalId: `x${trackId}`,
      itemId: null,
      addedAt: null,
    });
    replacePlaylistItems(db, yt!.id, [item(c!), item(a!)], null, 0);
    replacePlaylistItems(db, sp!.id, [item(a!), item(b!)], null, 0);
    const g = createGroup(db, {
      name: "Mix",
      mode: "view",
      primary: "spotify",
      members: [yt!.id, sp!.id],
    });
    const page = groupPage(db, g.id, 0, 100);
    expect(page.playlist).toBeNull();
    expect(page.total).toBe(3);
    expect(page.items.map((it) => [it.index, it.track.title])).toEqual([
      [0, "A"],
      [1, "B"],
      [2, "C"],
    ]);
    expect(groupPage(db, g.id, 2, 5).items.map((it) => it.track.id)).toEqual([c!]);
    expect(() => groupPage(db, 999, 0, 10)).toThrow(
      expect.objectContaining({ code: RpcCode.NOT_FOUND }),
    );
  });
});

describe("ui state", () => {
  test("round-trips JSON values; unset and corrupt keys are left out", () => {
    uiSet(db, "ui.recent", ["a", "b"]);
    uiSet(db, "ui.view", { id: "liked", cursor: 3 });
    kvSet(db, "ui.broken", "{");
    expect(uiGet(db, ["ui.recent", "ui.view", "ui.none", "ui.broken"])).toEqual({
      values: { "ui.recent": ["a", "b"], "ui.view": { id: "liked", cursor: 3 } },
    });
  });

  test("rejects values over 64 KB and values that aren't JSON", () => {
    const big = "x".repeat(UI_VALUE_MAX_BYTES);
    expect(() => uiSet(db, "ui.big", big)).toThrow(
      expect.objectContaining({ code: RpcCode.INVALID_PARAMS }),
    );
    expect(() => uiSet(db, "ui.nothing", undefined)).toThrow(
      expect.objectContaining({ code: RpcCode.INVALID_PARAMS }),
    );
    expect(uiGet(db, ["ui.big"]).values).toEqual({});
  });
});
