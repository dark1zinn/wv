import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect, type RpcClient } from "../../../src/ipc/client.ts";
import { RpcError } from "../../../src/ipc/errors.ts";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { ALBUMS, demoTrackId } from "../../fixtures/tui/library.ts";

/** The fake wvd the TUI tests run against: real socket and handshake, fixture data, in-memory player. */

let fake: FakeDaemon;
let client: RpcClient;
beforeEach(async () => {
  fake = await startFakeDaemon();
  client = await connect({ socket: fake.socket, client: "tui" });
});
afterEach(() => {
  client.close();
  fake.close();
});

test("reads answer from the fixture library", async () => {
  expect((await client.call("library.albums", {})).total).toBe(8);
  const liked = await client.call("library.tracks", { view: "liked" });
  expect(liked.total).toBeGreaterThan(0);
  expect(liked.items.every((i) => i.track.liked.length > 0 && i.likedAt !== null)).toBe(true);
  const album = await client.call("library.tracks", { view: "album", id: 1 });
  expect(album.items.map((i) => i.track.title)).toEqual(ALBUMS[0]!.tracks.map(([t]) => t));
  // Fixture-only fields stay off the wire.
  expect(Object.keys(album.items[0]!.track)).not.toContain("albumId");
  const { playlists, groups } = await client.call("playlists.list", {});
  expect(playlists.map((p) => p.name)).toContain("Night Drive");
  expect(groups.map((g) => [g.name, g.mode])).toEqual([
    ["Night Drive", "mirror"],
    ["Rainy Sundays", "view"],
  ]);
  const dl = await client.call("downloads.list", {});
  expect(dl.counts).toMatchObject({ running: 1, queued: 1, failed: 1, done: 1 });
  expect((await client.call("lyrics.get", { trackId: demoTrackId(7, 0) })).instrumental).toBe(true);
  const lyrics = await client.call("lyrics.get", { trackId: 1 });
  expect(lyrics.lines![0]).toEqual({ atMs: 9000, text: expect.any(String) });
  expect(fake.mutations()).toEqual([]);
});

test("the seeded player: album 1 queued, track 2 paused", async () => {
  const s = await client.call("player.state", {});
  expect(s).toMatchObject({ status: "paused", index: 1, queueLength: 6, positionMs: 63_000 });
  expect(s.track?.title).toBe("Harbor Lights at 4AM");
  const q = await client.call("queue.list", {});
  expect(q.autoplay).toMatchObject({ enabled: true, source: "YT Music radio" });
  expect(q.autoplay.items).toHaveLength(5);
});

test("mutations change state, notify subscribers and are logged", async () => {
  const seen: string[] = [];
  await client.subscribe(["player.state", "track.changed", "queue.changed"], (topic) =>
    seen.push(topic),
  );
  await client.call("player.next", {});
  expect(fake.state.index).toBe(2);
  // Moving the playing item keeps the cursor on it.
  await client.call("queue.move", { from: 2, to: 0 });
  expect(fake.state.index).toBe(0);
  // Inserting before the playing item shifts it down; "next" goes right after it.
  await client.call("queue.add", { trackIds: [20], position: 0 });
  expect(fake.state.index).toBe(1);
  await client.call("queue.add", { trackIds: [21], position: "next" });
  expect(fake.state.queue[2]).toBe(21);
  // The playing item can't be removed; removing before it shifts the cursor.
  await client.call("queue.remove", { indices: [0, 1] });
  expect(fake.state.index).toBe(0);
  await client.call("queue.undo", {});
  expect(fake.state.index).toBe(1);
  await client.call("player.repeat", {});
  expect(fake.state.repeat).toBe("one");
  await client.call("config.set", { key: "ui.keymap", value: "vim" });
  expect(fake.state.config.ui.keymap).toBe("vim");
  expect(fake.mutations().map((c) => c.method)).toEqual([
    "player.next",
    "queue.move",
    "queue.add",
    "queue.add",
    "queue.remove",
    "queue.undo",
    "player.repeat",
    "config.set",
  ]);
  expect(seen).toContain("track.changed");
  expect(seen).toContain("queue.changed");
  expect(seen).toContain("player.state");
});

test("emit() reaches subscribed clients", async () => {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  await client.subscribe(["toast"], (_t, p) => resolve(p));
  fake.emit("toast", { level: "warn", text: "Stream URL expired" });
  expect(await promise).toEqual({ level: "warn", text: "Stream URL expired" });
});

test("methods outside the fake fail loudly, bad config keys too", async () => {
  await expect(client.call("library.scan", {})).rejects.toThrow(RpcError);
  await expect(client.call("config.set", { key: "ui.nope", value: 1 })).rejects.toThrow(
    "unknown key",
  );
});
