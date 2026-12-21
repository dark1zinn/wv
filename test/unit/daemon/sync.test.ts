import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { defaultConfig } from "../../../src/core/config/load.ts";
import type { Config } from "../../../src/core/config/schema.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { linkPlaylists } from "../../../src/daemon/sync/admin.ts";
import { GroupSync } from "../../../src/daemon/sync/groups.ts";
import { LinkResolver } from "../../../src/daemon/sync/links.ts";
import { LibraryPuller } from "../../../src/daemon/sync/pull.ts";
import { SyncService } from "../../../src/daemon/sync/service.ts";
import { openDb } from "../../../src/db/index.ts";
import { getGroup, openIssues } from "../../../src/db/repo/groups.ts";
import { copyTrack, getTracks } from "../../../src/db/repo/library.ts";
import { listPlaylists, playlistTrackIds } from "../../../src/db/repo/playlists.ts";
import type { GroupPlanView } from "../../../src/ipc/protocol.ts";
import type {
  AccountProvider,
  PlaylistRemoval,
  ProviderPlaylist,
  ProviderTrack,
} from "../../../src/providers/types.ts";

/** Songs both services carry (same title/artist/duration, so the matcher links them), plus service-only ones. */
const SONGS: Record<string, { title: string; artist: string }> = {
  a: { title: "Around the World", artist: "Daft Punk" },
  b: { title: "Bohemian Rhapsody", artist: "Queen" },
  c: { title: "Clocks", artist: "Coldplay" },
  d: { title: "Dreams", artist: "Fleetwood Mac" },
  e: { title: "Everlong", artist: "Foo Fighters" },
  f: { title: "Feel Good Inc.", artist: "Gorillaz" },
  g: { title: "Gimme Shelter", artist: "The Rolling Stones" },
};

/** An account with in-memory playlists and likes; ids are `<prefix>-<song>`. */
class FakeAccount implements AccountProvider {
  readonly id: AccountProvider["id"];
  readonly service: AccountProvider["service"];
  readonly prefix: string;
  /** Songs the service doesn't have (search finds nothing). */
  missing = new Set<string>();
  lists = new Map<string, { name: string; rows: { id: string; uid: string; at: number }[] }>();
  likes: string[] = [];
  writes: string[] = [];
  failWrites = false;
  /** Rows come without an added date (YouTube Music). */
  noDates = false;
  #uid = 0;
  #now: () => number;

  constructor(id: AccountProvider["id"], service: AccountProvider["service"], now: () => number) {
    this.id = id;
    this.service = service;
    this.prefix = service === "spotify" ? "sp" : "yt";
    this.#now = now;
  }

  track(song: string): ProviderTrack {
    const s = SONGS[song]!;
    return {
      provider: this.service,
      id: `${this.prefix}-${song}`,
      title: s.title,
      artists: [{ name: s.artist }],
      durationMs: 200_000,
    };
  }

  /** Seed a playlist (as the user would have it), rows added long ago. */
  seed(listId: string, name: string, songs: string[], at = 1) {
    this.lists.set(listId, {
      name,
      rows: songs.map((s) => ({ id: `${this.prefix}-${s}`, uid: `u${++this.#uid}`, at })),
    });
  }

  /** A user edit made directly in the service's app. */
  userAdd(listId: string, song: string) {
    this.lists
      .get(listId)!
      .rows.push({ id: `${this.prefix}-${song}`, uid: `u${++this.#uid}`, at: this.#now() });
  }

  userRemove(listId: string, song: string) {
    const l = this.lists.get(listId)!;
    l.rows = l.rows.filter((r) => r.id !== `${this.prefix}-${song}`);
  }

  songs(listId: string): string[] {
    return this.lists.get(listId)!.rows.map((r) => r.id.slice(3));
  }

  #pl(id: string): ProviderPlaylist {
    const l = this.lists.get(id)!;
    return { provider: this.service, id, name: l.name, writable: true, trackCount: l.rows.length };
  }

  async account() {
    return { name: "tester" };
  }
  async myPlaylists() {
    return { items: [...this.lists.keys()].map((id) => this.#pl(id)), next: null };
  }
  async playlist(id: string) {
    return this.lists.has(id) ? this.#pl(id) : null;
  }
  async playlistItems(id: string) {
    const l = this.lists.get(id)!;
    return {
      items: l.rows.map((r) => ({
        track: this.track(r.id.slice(3)),
        itemId: r.uid,
        ...(this.noDates ? {} : { addedAt: r.at }),
      })),
      next: null,
      total: l.rows.length,
    };
  }
  async likedTracks() {
    return {
      items: this.likes.map((id) => ({ track: this.track(id.slice(3)), likedAt: 1 })),
      next: null,
    };
  }
  async setLiked(ids: string[], liked: boolean) {
    if (this.failWrites) throw new Error("write refused");
    this.writes.push(`${liked ? "like" : "unlike"} ${ids.join(",")}`);
    for (const id of ids) {
      this.likes = this.likes.filter((x) => x !== id);
      if (liked) this.likes.unshift(id);
    }
  }
  async playlistAdd(playlistId: string, ids: string[]) {
    if (this.failWrites) throw new Error("write refused");
    this.writes.push(`add ${playlistId} ${ids.join(",")}`);
    for (const id of ids)
      this.lists.get(playlistId)!.rows.push({ id, uid: `u${++this.#uid}`, at: this.#now() });
  }
  async playlistRemove(playlistId: string, items: PlaylistRemoval[]) {
    if (this.failWrites) throw new Error("write refused");
    this.writes.push(`remove ${playlistId} ${items.map((i) => i.id).join(",")}`);
    const l = this.lists.get(playlistId)!;
    l.rows = l.rows.filter(
      (r) => !items.some((i) => i.id === r.id && (!i.itemId || i.itemId === r.uid)),
    );
  }
  async searchTracks(q: string) {
    const song = Object.keys(SONGS).find((k) => q.includes(SONGS[k]!.title));
    return song && !this.missing.has(song) ? [this.track(song)] : [];
  }
}

interface World {
  db: Database;
  sp: FakeAccount;
  yt: FakeAccount;
  sync: SyncService;
  groups: GroupSync;
  config: Config;
  tick(ms?: number): void;
}

function world(configure: (c: Config) => void = () => {}): World {
  let now = 1_000_000;
  const clock = () => now;
  const config = structuredClone(defaultConfig);
  configure(config);
  const db = openDb(":memory:", { log: nullLogger });
  const catalog = new Catalog({ db, log: nullLogger, ytmusic: null, now: clock });
  const sp = new FakeAccount("spotify-web", "spotify", clock);
  const yt = new FakeAccount("ytmusic", "ytmusic", clock);
  const byService = { spotify: sp, ytmusic: yt } as const;
  const puller = new LibraryPuller({
    db,
    log: nullLogger,
    importTrack: (t) => catalog.importTrack(t),
    emit: () => {},
    onAuthError: () => {},
    now: clock,
  });
  const links = new LinkResolver({ db, log: nullLogger, now: clock });
  const groups = new GroupSync({
    db,
    log: nullLogger,
    links,
    provider: (s) => byService[s],
    refresh: (p, row) => puller.refreshPlaylist(p, row),
    confirmFirstRun: config.sync.mirror_confirm_first_run,
    now: clock,
  });
  const sync = new SyncService({
    db,
    log: nullLogger,
    config,
    puller,
    groups,
    links,
    providers: (services) => [sp, yt].filter((p) => !services || services.includes(p.service)),
    provider: (s) => byService[s],
    emit: () => {},
    now: clock,
  });
  return { db, sp, yt, sync, groups, config, tick: (ms = 60_000) => void (now += ms) };
}

/** Link the two seeded "Mix" playlists and return the group id. */
async function linkMix(w: World, mode: "mirror" | "push" = "mirror") {
  await w.sync.run();
  const ids = listPlaylists(w.db).map((p) => p.id);
  const { group, plan } = await linkPlaylists(w.db, w.config, w.groups, { ids, mode });
  return { id: group.id, plan };
}

function titlesOf(plan: GroupPlanView | null | undefined, service: string, kind: "add" | "remove") {
  return plan?.sides.find((s) => s.service === service)?.[kind].map((t) => t.title) ?? [];
}

describe("linked playlist groups", () => {
  let w: World;
  beforeEach(() => {
    w = world();
  });

  test("linking previews the first mirror run and writes nothing until confirmed", async () => {
    w.sp.seed("SP1", "Mix", ["a", "b", "c"]);
    w.yt.seed("YT1", "Mix", ["b", "d"]);
    const { id, plan } = await linkMix(w);
    expect(titlesOf(plan, "spotify", "add")).toEqual(["Dreams"]);
    expect(titlesOf(plan, "ytmusic", "add")).toEqual(["Around the World", "Clocks"]);
    // A scheduled sync leaves an unconfirmed group alone.
    const r = await w.sync.run();
    expect(r.groups[0]).toEqual(
      expect.objectContaining({ applied: false, skipped: "unconfirmed" }),
    );
    expect(w.sp.writes).toEqual([]);
    expect(w.yt.writes).toEqual([]);

    const ok = await w.sync.run({ groupId: id, confirm: true });
    expect(ok.groups[0]?.applied).toBe(true);
    expect(ok.runId).not.toBeNull();
    expect(w.sp.songs("SP1")).toEqual(["a", "b", "c", "d"]);
    expect(w.yt.songs("YT1")).toEqual(["b", "d", "a", "c"]);
    expect(getGroup(w.db, id)?.confirmedAt).not.toBeNull();
  });

  test("a mirrored playlist converges after edits on both sides, and the dry run predicts the writes", async () => {
    w.sp.seed("SP1", "Mix", ["a", "b", "c"]);
    w.yt.seed("YT1", "Mix", ["a", "b", "c"]);
    const { id } = await linkMix(w);
    await w.sync.run({ groupId: id, confirm: true });
    w.tick();
    // Edits in both apps: Spotify adds d and drops b; YouTube Music adds e and drops c.
    w.sp.userAdd("SP1", "d");
    w.sp.userRemove("SP1", "b");
    w.yt.userAdd("YT1", "e");
    w.yt.userRemove("YT1", "c");
    w.tick();

    const dry = await w.sync.run({ dryRun: true });
    const plan = dry.groups[0]?.plan;
    expect(titlesOf(plan, "spotify", "add")).toEqual(["Everlong"]);
    expect(titlesOf(plan, "spotify", "remove")).toEqual(["Clocks"]);
    expect(titlesOf(plan, "ytmusic", "add")).toEqual(["Dreams"]);
    expect(titlesOf(plan, "ytmusic", "remove")).toEqual(["Bohemian Rhapsody"]);
    expect(w.sp.writes.length + w.yt.writes.length).toBe(0);
    expect(dry.runId).toBeNull();

    const applied = await w.sync.run();
    // Same writes; track badges may differ since applying links the tracks it adds.
    for (const service of ["spotify", "ytmusic"])
      for (const kind of ["add", "remove"] as const)
        expect(titlesOf(applied.groups[0]?.plan, service, kind)).toEqual(
          titlesOf(plan, service, kind),
        );
    expect(new Set(w.sp.songs("SP1"))).toEqual(new Set(["a", "d", "e"]));
    expect(new Set(w.yt.songs("YT1"))).toEqual(new Set(["a", "d", "e"]));

    // Converged: the next run has nothing to do.
    const again = await w.sync.run();
    expect(again.groups[0]?.plan?.empty).toBe(true);
    expect(again.runId).toBeNull();
  });

  test("a track the other service doesn't have becomes an issue and is never removed from its side", async () => {
    w.sp.seed("SP1", "Mix", ["a", "g"]);
    w.yt.seed("YT1", "Mix", ["a"]);
    w.yt.missing.add("g");
    const { id, plan } = await linkMix(w);
    expect(plan?.sides.find((s) => s.service === "ytmusic")?.unresolved).toEqual([
      expect.objectContaining({
        reason: "unmatched",
        track: expect.objectContaining({ title: "Gimme Shelter" }),
      }),
    ]);
    // The dry run (link preview) recorded nothing.
    expect(openIssues(w.db)).toEqual([]);
    await w.sync.run({ groupId: id, confirm: true });
    expect(openIssues(w.db)).toEqual([
      expect.objectContaining({ kind: "unmatched", service: "ytmusic" }),
    ]);
    w.tick();
    await w.sync.run();
    await w.sync.run();
    expect(w.sp.songs("SP1")).toEqual(["a", "g"]);
    expect(openIssues(w.db)).toHaveLength(1);
  });

  test("two catalog copies of one song are merged, not added again: the next plan is empty", async () => {
    w.sp.seed("SP1", "Mix", ["a", "b"]);
    w.yt.seed("YT1", "Mix", ["a", "b"]);
    await w.sync.run();
    // Simulate an import that missed the match: YouTube Music's "a" sits on its own catalog entry.
    const spRow = listPlaylists(w.db, "spotify")[0]!;
    const ytRow = listPlaylists(w.db, "ytmusic")[0]!;
    const original = playlistTrackIds(w.db, spRow.id)[0]!;
    const copy = copyTrack(w.db, original, 1)!;
    w.db
      .query(
        "UPDATE track_links SET track_id = ? WHERE provider = 'ytmusic' AND external_id = 'yt-a'",
      )
      .run(copy);
    w.db
      .query("UPDATE playlist_items SET track_id = ? WHERE playlist_id = ? AND track_id = ?")
      .run(copy, ytRow.id, original);

    const {
      group: { id },
      plan,
    } = await linkPlaylists(w.db, w.config, w.groups, {
      ids: [spRow.id, ytRow.id],
      mode: "mirror",
    });
    // The dry run already sees that both sides hold the song.
    expect(plan?.empty).toBe(true);
    const r = await w.sync.run({ groupId: id, confirm: true });
    expect(r.groups[0]?.skipped).toBeUndefined();
    expect(getGroup(w.db, id)?.base).not.toBeNull();
    expect(r.groups[0]?.plan?.empty).toBe(true);
    expect(w.sp.songs("SP1")).toEqual(["a", "b"]);
    expect(w.yt.songs("YT1")).toEqual(["a", "b"]);
    expect(w.sp.writes).toEqual([]);
    expect(w.yt.writes).toEqual([]);
    w.tick();
    const again = await w.sync.run();
    expect(again.groups[0]?.plan?.empty).toBe(true);
  });

  test("push copies the primary and drops what the other side has extra", async () => {
    w.sp.seed("SP1", "Mix", ["a", "b"]);
    w.yt.seed("YT1", "Mix", ["b", "c"]);
    const { id } = await linkMix(w, "push");
    await w.sync.run({ groupId: id, confirm: true });
    expect(w.sp.writes).toEqual([]);
    expect(w.yt.songs("YT1")).toEqual(["b", "a"]);
  });

  test("a failed write becomes an issue; the other side still syncs", async () => {
    w.sp.seed("SP1", "Mix", ["a"]);
    w.yt.seed("YT1", "Mix", ["b"]);
    const { id } = await linkMix(w);
    w.sp.failWrites = true;
    const r = await w.sync.run({ groupId: id, confirm: true });
    expect(r.groups[0]?.error).toContain("write refused");
    expect(w.yt.songs("YT1")).toEqual(["b", "a"]);
    expect(openIssues(w.db).map((i) => i.kind)).toEqual(["write_failed"]);
    // b never reached Spotify, so it isn't in the base: the next run adds it again instead of deleting it.
    w.sp.failWrites = false;
    w.tick();
    await w.sync.run();
    expect(w.sp.songs("SP1")).toEqual(["a", "b"]);
    expect(w.yt.songs("YT1")).toEqual(["b", "a"]);
  });

  test("undo reverts the last run's playlist writes and its base", async () => {
    w.sp.seed("SP1", "Mix", ["a", "b"]);
    w.yt.seed("YT1", "Mix", ["a", "b"]);
    const { id } = await linkMix(w);
    await w.sync.run({ groupId: id, confirm: true });
    const before = getGroup(w.db, id);
    w.tick();
    w.sp.userAdd("SP1", "c");
    w.yt.userRemove("YT1", "a");
    w.tick();
    await w.sync.run();
    expect(w.yt.songs("YT1")).toEqual(["b", "c"]);
    expect(w.sp.songs("SP1")).toEqual(["b", "c"]);

    const u = await w.sync.undo();
    expect(u.failed).toEqual([]);
    expect(u.paused).toEqual(["Mix"]);
    expect(w.sp.songs("SP1")).toEqual(["b", "c", "a"]);
    expect(w.yt.songs("YT1")).toEqual(["b"]);
    // The base goes back too, so the next merge compares against what both sides held before the undone run.
    const after = getGroup(w.db, id);
    expect([after?.base, after?.baseAt]).toEqual([before?.base, before?.baseAt]);
    // The group waits for the user: a scheduled sync doesn't write the undone state away.
    w.sp.writes = [];
    w.yt.writes = [];
    w.tick();
    const next = await w.sync.run();
    expect(next.groups[0]).toEqual(
      expect.objectContaining({ applied: false, skipped: "unconfirmed" }),
    );
    expect([...w.sp.writes, ...w.yt.writes]).toEqual([]);
    // A second undo goes to the run before (the first mirror run).
    expect((await w.sync.undo()).runId).not.toBe(u.runId);
  });

  test("a re-add on a service without row dates (YouTube Music) wins over a removal on the other side", async () => {
    w.yt.noDates = true;
    w.sp.seed("SP1", "Mix", ["a", "b"]);
    w.yt.seed("YT1", "Mix", ["a", "b"]);
    const { id } = await linkMix(w);
    await w.sync.run({ groupId: id, confirm: true });
    w.tick();
    // YouTube Music drops "a" and a pull sees it gone; then the user adds it back, and removes it on Spotify.
    w.yt.userRemove("YT1", "a");
    await w.sync.run({ groupId: id, dryRun: true });
    w.tick();
    w.yt.userAdd("YT1", "a");
    w.sp.userRemove("SP1", "a");
    w.tick();
    await w.sync.run();
    expect(w.yt.songs("YT1")).toEqual(["b", "a"]);
    expect(w.sp.songs("SP1")).toEqual(["b", "a"]);
  });

  test("the group union plays the primary's order, then the other side's extras", async () => {
    w.sp.seed("SP1", "Mix", ["a", "b"]);
    w.yt.seed("YT1", "Mix", ["c", "a"]);
    const { id } = await linkMix(w);
    const catalog = new Catalog({ db: w.db, log: nullLogger, ytmusic: null });
    const ids = await catalog.expand({ group: id });
    expect(getTracks(w.db, ids).map((t) => t.title)).toEqual([
      "Around the World",
      "Bohemian Rhapsody",
      "Clocks",
    ]);
  });
});

describe("likes", () => {
  test("liking writes to every service in likes.write_to, linking by search, and undo unlikes", async () => {
    const w = world();
    w.sp.seed("SP1", "Mix", ["a"]);
    await w.sync.run();
    const trackId = playlistTrackIds(w.db, listPlaylists(w.db, "spotify")[0]!.id)[0]!;
    const r = await w.sync.like([trackId], true);
    expect(r.services.map((s) => [s.service, s.applied])).toEqual([
      ["spotify", 1],
      ["ytmusic", 1],
    ]);
    expect(w.sp.likes).toEqual(["sp-a"]);
    expect(w.yt.likes).toEqual(["yt-a"]);
    await w.sync.undo();
    expect(w.sp.likes).toEqual([]);
    expect(w.yt.likes).toEqual([]);
  });

  test("write_to primary only touches the first service", async () => {
    const w = world((c) => void (c.likes.write_to = "primary"));
    w.sp.seed("SP1", "Mix", ["a"]);
    await w.sync.run();
    const trackId = playlistTrackIds(w.db, listPlaylists(w.db, "spotify")[0]!.id)[0]!;
    await w.sync.like([trackId], true);
    expect(w.sp.likes).toEqual(["sp-a"]);
    expect(w.yt.likes).toEqual([]);
  });

  test("propagate copies likes to the other service during a sync", async () => {
    const w = world((c) => void (c.likes.propagate = true));
    w.sp.likes = ["sp-a", "sp-b"];
    w.yt.likes = ["yt-c"];
    await w.sync.run();
    expect(new Set(w.yt.likes)).toEqual(new Set(["yt-a", "yt-b", "yt-c"]));
    expect(new Set(w.sp.likes)).toEqual(new Set(["sp-a", "sp-b", "sp-c"]));
  });
});
