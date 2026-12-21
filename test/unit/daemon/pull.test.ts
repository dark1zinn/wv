import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { LibraryPuller } from "../../../src/daemon/sync/pull.ts";
import { openDb } from "../../../src/db/index.ts";
import { likedPage, listPlaylists, playlistTrackIds } from "../../../src/db/repo/playlists.ts";
import { getTracks } from "../../../src/db/repo/library.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import type {
  AccountProvider,
  LikedEntry,
  Page,
  PlaylistEntry,
  ProviderPlaylist,
  ProviderTrack,
} from "../../../src/providers/types.ts";

function track(id: string, title = `Song ${id}`, artist = `Artist ${id}`): ProviderTrack {
  return { provider: "spotify", id, title, artists: [{ name: artist }], durationMs: 200_000 };
}

/** Pages of 2; counts every call so tests can assert what was (re)fetched. */
class FakeProvider implements AccountProvider {
  readonly id: AccountProvider["id"];
  readonly service: AccountProvider["service"];
  playlists: ProviderPlaylist[] = [];
  items: Record<string, PlaylistEntry[]> = {};
  likes: LikedEntry[] = [];
  calls: string[] = [];
  failPlaylist: string | null = null;
  authFailOn: string | null = null;

  constructor(
    id: AccountProvider["id"] = "spotify-web",
    service: AccountProvider["service"] = "spotify",
  ) {
    this.id = id;
    this.service = service;
  }

  #page<T>(all: T[], cursor?: string): Page<T> {
    const at = cursor ? Number(cursor) : 0;
    const items = all.slice(at, at + 2);
    return { items, next: at + 2 < all.length ? String(at + 2) : null, total: all.length };
  }

  #call(name: string) {
    this.calls.push(name);
    if (this.authFailOn === name) throw new ProviderError(this.id, "auth", "cookie expired");
  }

  async account() {
    this.#call("account");
    return { name: "me" };
  }
  async myPlaylists(cursor?: string) {
    this.#call("myPlaylists");
    return this.#page(this.playlists, cursor);
  }
  async playlist(id: string) {
    return this.playlists.find((p) => p.id === id) ?? null;
  }
  async playlistItems(id: string, cursor?: string) {
    this.#call(`items:${id}`);
    if (this.failPlaylist === id) throw new ProviderError(this.id, "unavailable", "gone");
    return this.#page(this.items[id] ?? [], cursor);
  }
  async likedTracks(cursor?: string) {
    this.#call("likedTracks");
    return this.#page(this.likes, cursor);
  }
  async setLiked() {}
  async playlistAdd() {}
  async playlistRemove() {}
  async searchTracks() {
    return [];
  }
}

function setup(now = () => 1_000_000) {
  const db: Database = openDb(":memory:", { log: nullLogger });
  const catalog = new Catalog({ db, log: nullLogger, ytmusic: null, now });
  const authErrors: string[] = [];
  const events: string[] = [];
  const puller = new LibraryPuller({
    db,
    log: nullLogger,
    importTrack: (t) => catalog.importTrack(t),
    emit: (topic) => events.push(topic),
    onAuthError: (p, e) => authErrors.push(`${p.id}:${e.message}`),
    now,
  });
  return { db, puller, authErrors, events };
}

function titles(db: Database, ids: number[]): string[] {
  return getTracks(db, ids).map((t) => t.title);
}

describe("LibraryPuller", () => {
  test("stores playlists in library order with their items and the likes", async () => {
    const { db, puller } = setup();
    const p = new FakeProvider();
    p.playlists = [
      {
        provider: "spotify",
        id: "pB",
        name: "Second",
        writable: true,
        snapshot: "s1",
        trackCount: 3,
      },
      {
        provider: "spotify",
        id: "pA",
        name: "First",
        writable: false,
        snapshot: "s1",
        trackCount: 1,
      },
    ];
    p.items = {
      pB: [{ track: track("1") }, { track: track("2") }, { track: track("3") }],
      pA: [{ track: track("4") }],
    };
    p.likes = [
      { track: track("2"), likedAt: 500 },
      { track: track("5"), likedAt: 400 },
    ];
    const r = await puller.pull([p]);
    expect(r.services).toEqual([
      expect.objectContaining({
        service: "spotify",
        ok: true,
        playlists: 2,
        playlistsFetched: 2,
        likes: 2,
      }),
    ]);
    const lists = listPlaylists(db, "spotify");
    expect(lists.map((l) => l.name)).toEqual(["Second", "First"]);
    expect(titles(db, playlistTrackIds(db, lists[0]!.id))).toEqual(["Song 1", "Song 2", "Song 3"]);
    const liked = likedPage(db, null, 0, 10);
    expect(
      titles(
        db,
        liked.rows.map((x) => x.trackId),
      ),
    ).toEqual(["Song 2", "Song 5"]);
    // The same Spotify id in a playlist and in likes is one canonical track.
    expect(liked.rows[0]!.trackId).toBe(playlistTrackIds(db, lists[0]!.id)[1]!);
  });

  test("skips playlists whose snapshot didn't change and drops ones that left the library", async () => {
    const { db, puller } = setup();
    const p = new FakeProvider();
    p.playlists = [
      { provider: "spotify", id: "pA", name: "A", writable: true, snapshot: "s1" },
      { provider: "spotify", id: "pB", name: "B", writable: true, snapshot: "s1" },
    ];
    p.items = { pA: [{ track: track("1") }], pB: [{ track: track("2") }] };
    await puller.pull([p]);
    p.calls = [];
    p.playlists = [
      { provider: "spotify", id: "pA", name: "A renamed", writable: true, snapshot: "s2" },
    ];
    p.items = { pA: [{ track: track("1") }, { track: track("3") }] };
    const r = await puller.pull([p]);
    expect(r.services[0]?.playlistsFetched).toBe(1);
    expect(listPlaylists(db, "spotify").map((l) => l.name)).toEqual(["A renamed"]);
    p.calls = [];
    await puller.pull([p]);
    expect(p.calls.filter((c) => c.startsWith("items:"))).toEqual([]);
  });

  test("providers without snapshots refetch only when the first page or count changes", async () => {
    const { db, puller } = setup();
    const p = new FakeProvider("ytmusic", "ytmusic");
    p.playlists = [{ provider: "ytmusic", id: "PL1", name: "Mix", writable: true }];
    p.items = { PL1: [{ track: track("a") }, { track: track("b") }, { track: track("c") }] };
    await puller.pull([p]);
    p.calls = [];
    await puller.pull([p]);
    // Only the first page was read to compare.
    expect(p.calls.filter((c) => c === "items:PL1")).toHaveLength(1);
    p.items.PL1!.push({ track: track("d") });
    p.calls = [];
    const r = await puller.pull([p]);
    expect(r.services[0]?.playlistsFetched).toBe(1);
    const id = listPlaylists(db, "ytmusic")[0]!.id;
    expect(playlistTrackIds(db, id)).toHaveLength(4);
  });

  test("likes without timestamps keep the provider's order", async () => {
    const { db, puller } = setup();
    const p = new FakeProvider("ytmusic", "ytmusic");
    p.likes = [{ track: track("x") }, { track: track("y") }, { track: track("z") }];
    await puller.pull([p]);
    expect(
      titles(
        db,
        likedPage(db, "ytmusic", 0, 10).rows.map((r) => r.trackId),
      ),
    ).toEqual(["Song x", "Song y", "Song z"]);
  });

  test("an unchanged likes list isn't paged again", async () => {
    const { puller } = setup();
    const p = new FakeProvider();
    p.likes = [1, 2, 3, 4, 5].map((n) => ({ track: track(String(n)), likedAt: 100 - n }));
    await puller.pull([p]);
    p.calls = [];
    const r = await puller.pull([p]);
    expect(p.calls.filter((c) => c === "likedTracks")).toHaveLength(1);
    expect(r.services[0]?.likes).toBe(5);
  });

  test("a broken playlist doesn't stop the rest", async () => {
    const { db, puller } = setup();
    const p = new FakeProvider();
    p.playlists = [
      { provider: "spotify", id: "bad", name: "Bad", writable: true, snapshot: "1" },
      { provider: "spotify", id: "good", name: "Good", writable: true, snapshot: "1" },
    ];
    p.items = { good: [{ track: track("1") }] };
    p.failPlaylist = "bad";
    const r = await puller.pull([p]);
    expect(r.services[0]).toEqual(expect.objectContaining({ ok: true, playlistsFetched: 1 }));
    const good = listPlaylists(db).find((l) => l.name === "Good")!;
    expect(playlistTrackIds(db, good.id)).toHaveLength(1);
  });

  test("dead credentials stop the provider's pull and are reported once", async () => {
    const { puller, authErrors, events } = setup();
    const p = new FakeProvider();
    p.authFailOn = "myPlaylists";
    const r = await puller.pull([p]);
    expect(r.services[0]).toEqual(expect.objectContaining({ ok: false, error: "cookie expired" }));
    expect(authErrors).toEqual(["spotify-web:cookie expired"]);
    expect(p.calls).toEqual(["myPlaylists"]);
    expect(events).not.toContain("library.changed");
  });

  test("a provider only drops the playlists it listed itself", async () => {
    const { db, puller } = setup();
    const web = new FakeProvider("spotify-web");
    const api = new FakeProvider("spotify-api");
    const mine = {
      provider: "spotify",
      id: "mine",
      name: "Mine",
      writable: true,
      snapshot: "1",
    } as const;
    const editorial = {
      provider: "spotify",
      id: "top",
      name: "Your Top Songs",
      writable: false,
      snapshot: "1",
    } as const;
    web.playlists = [mine, editorial];
    // The Web API hides Spotify-owned playlists from development-mode apps.
    api.playlists = [mine];
    await puller.pull([web]);
    await puller.pull([api]);
    expect(listPlaylists(db, "spotify").map((p) => p.name)).toEqual(["Mine", "Your Top Songs"]);
    web.playlists = [mine];
    await puller.pull([web]);
    expect(listPlaylists(db, "spotify").map((p) => p.name)).toEqual(["Mine"]);
  });

  test("lists without a provider snapshot are refetched in full once a day", async () => {
    let now = 1_000_000;
    const { db, puller } = setup(() => now);
    const p = new FakeProvider("ytmusic", "ytmusic");
    p.likes = [1, 2, 3, 4, 5].map((n) => ({ track: track(String(n)) }));
    await puller.pull([p]);
    // An old like (page 2) is replaced; the count and the first page stay the same.
    p.likes[4] = { track: track("6") };
    await puller.pull([p]);
    expect(
      titles(
        db,
        likedPage(db, "ytmusic", 0, 10).rows.map((r) => r.trackId),
      ),
    ).toContain("Song 5");
    now += 25 * 60 * 60 * 1000;
    await puller.pull([p]);
    const after = titles(
      db,
      likedPage(db, "ytmusic", 0, 10).rows.map((r) => r.trackId),
    );
    expect(after).toContain("Song 6");
    expect(after).not.toContain("Song 5");
  });

  test("large lists import across several transactions", async () => {
    const { db, puller } = setup();
    const p = new FakeProvider();
    p.likes = Array.from({ length: 450 }, (_, n) => ({
      track: track(`t${n}`),
      likedAt: 10_000 - n,
    }));
    const r = await puller.pull([p]);
    expect(r.services[0]?.likes).toBe(450);
    expect(likedPage(db, "spotify", 0, 1).total).toBe(450);
  });

  test("concurrent pulls share one run", async () => {
    const { puller } = setup();
    const p = new FakeProvider();
    const [a, b] = await Promise.all([puller.pull([p]), puller.pull([p])]);
    expect(a).toBe(b);
    expect(p.calls.filter((c) => c === "myPlaylists")).toHaveLength(1);
  });
});
