import { afterEach, describe, expect, test } from "bun:test";
import type { PlayerSnapshot } from "../../../src/ipc/protocol.ts";
import { QUIT_ALL_MESSAGE, QUIT_MESSAGE } from "../../../src/tui/store/actions.ts";
import { firstSelectable, selection, snap, step } from "../../../src/tui/store/cursor.ts";
import { MAX_TOASTS, Store, TOAST_MS } from "../../../src/tui/store/index.ts";
import { builtinTheme } from "../../../src/tui/theme/themes.ts";
import { likedView } from "../../../src/tui/views/liked.ts";
import type { Row } from "../../../src/tui/views/types.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { FakeClock, type Harness, storeWithFake } from "./helpers.tsx";

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

const methods = (hh: Harness) => hh.fake.calls.map((c) => c.method);

describe("cursor", () => {
  const rows: Row[] = [
    { type: "header", text: "A" },
    { type: "item", id: "1", segs: [], match: "one" },
    { type: "header", text: "B" },
    { type: "item", id: "2", segs: [], match: "two" },
    { type: "item", id: "3", segs: [], match: "three" },
  ];

  test("moves step over headers and stop at the ends", () => {
    expect(firstSelectable(rows)).toBe(1);
    expect(step(rows, 1, 1)).toBe(3);
    expect(step(rows, 3, -1)).toBe(1);
    expect(step(rows, 1, -5)).toBe(1);
    expect(step(rows, 1, 10)).toBe(4);
    expect(snap(rows, 0)).toBe(1);
    expect(snap(rows, 2)).toBe(3);
  });

  test("the selection spans anchor to cursor without headers", () => {
    expect(selection(rows, { cur: 4, top: 0, anchor: 1 })).toEqual([1, 3, 4]);
    expect(selection(rows, { cur: 3, top: 0, anchor: null })).toEqual([3]);
  });
});

describe("cancel (Esc) order", () => {
  test("mode and anchor, then the filter, then error toasts", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("/");
    s.key("n");
    s.key("Enter");
    expect(s.ui.filter).toBe("n");
    s.run("visual");
    s.key("Down");
    expect(s.mode).toBe("VISUAL");
    expect(s.cursor().anchor).not.toBeNull();
    s.toast("boom", "error");
    s.toast("fyi");

    s.key("Esc");
    expect(s.mode).toBe("NORMAL");
    expect(s.cursor().anchor).toBeNull();
    expect(s.ui.filter).toBe("n");
    s.key("Esc");
    expect(s.ui.filter).toBe("");
    expect(s.toasts.map((t) => t.text)).toEqual(["boom", "fyi"]);
    s.key("Esc");
    expect(s.toasts.map((t) => t.text)).toEqual(["fyi"]);
  });

  test("an anchor alone goes before the filter", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.ui.filter = "a";
    s.key("S-Down");
    expect(s.cursor().anchor).toBe(0);
    s.key("Esc");
    expect(s.cursor().anchor).toBeNull();
    expect(s.ui.filter).toBe("a");
  });
});

describe("toasts", () => {
  test("info lives 4 s, errors stay, 3 visible, all logged", async () => {
    h = await storeWithFake();
    const { store: s, clock } = h;
    s.toast("one");
    clock.advance(TOAST_MS - 1);
    expect(s.toasts.map((t) => t.text)).toEqual(["one"]);
    clock.advance(1);
    expect(s.toasts).toEqual([]);

    s.toast("bad", "error");
    for (const t of ["a", "b", "c"]) s.toast(t, "warn");
    expect(s.visibleToasts().map((t) => t.text)).toEqual(["a", "b", "c"]);
    expect(s.visibleToasts()).toHaveLength(MAX_TOASTS);
    clock.advance(60_000);
    expect(s.toasts.map((t) => t.text)).toEqual(["bad"]);
    expect(s.messages.map((m) => m.text)).toEqual(["one", "bad", "a", "b", "c"]);
  });
});

describe("filter", () => {
  test("/ filters as you type; Enter keeps it; Esc in INSERT clears it", async () => {
    h = await storeWithFake();
    const s = h.store;
    const all = s.rows().length;
    s.key("Down");
    s.key("/");
    expect(s.mode).toBe("INSERT");
    for (const ch of "neon") s.key(ch);
    expect(s.rows().length).toBeLessThan(all);
    expect(s.rows().every((r) => r.type === "track" && /n.*e.*o.*n/i.test(r.match))).toBe(true);
    expect(s.cursor().cur).toBe(0);
    s.key("Enter");
    expect(s.mode).toBe("NORMAL");
    expect(s.ui.filter).toBe("neon");
    s.key("/");
    s.key("Esc");
    expect(s.ui.filter).toBe("");
    expect(s.rows()).toHaveLength(all);
  });

  test("n/F3 without a filter warns", async () => {
    h = await storeWithFake();
    h.store.key("F3");
    expect(h.store.toasts.at(-1)).toMatchObject({
      level: "warn",
      text: "No active filter — press / first",
    });
  });
});

/** A client whose replies the test controls. */
function stubStore(reply: (method: string, params: unknown) => Promise<unknown>) {
  const calls: { method: string; params: unknown }[] = [];
  const clock = new FakeClock();
  const store = new Store({
    client: {
      call: ((method: string, params: unknown) => {
        calls.push({ method, params });
        return reply(method, params);
      }) as never,
      subscribe: async () => {},
    },
    config: structuredClone(defaultConfig),
    theme: builtinTheme("wave"),
    loadTheme: async () => builtinTheme("wave"),
    loadOverrides: async () => ({ problems: [] }),
    exit: () => {},
    width: 120,
    height: 36,
    now: clock.now,
    setTimer: clock.setTimer,
  });
  return { store, calls, clock };
}

const track = {
  id: 7,
  title: "Song",
  artists: ["Band"],
  album: "Record",
  year: 2020,
  durationMs: 200_000,
  source: "ytmusic" as const,
  path: null,
  services: ["spotify" as const, "ytmusic" as const],
  local: false,
  liked: [],
  confidence: 0.9,
};

const snapshot = (over: Partial<PlayerSnapshot> = {}): PlayerSnapshot => ({
  status: "paused",
  track,
  positionMs: 10_000,
  durationMs: 200_000,
  volume: 50,
  muted: false,
  shuffle: false,
  repeat: "off",
  index: 0,
  queueLength: 1,
  engine: "mpv",
  sampledAt: 0,
  stream: null,
  ...over,
});

describe("optimistic updates", () => {
  test("play/pause flips at once and adopts the reply", async () => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const { store } = stubStore(() => promise);
    store.setPlayer(snapshot());
    store.key("Space");
    expect(store.d.player?.status).toBe("playing");
    resolve(snapshot({ status: "playing", positionMs: 12_345 }));
    await store.idle();
    expect(store.d.player?.positionMs).toBe(12_345);
  });

  test("a failed toggle toasts the error and refetches the real state", async () => {
    const { store, calls } = stubStore(async (m) => {
      if (m === "player.toggle") throw new Error("engine is gone");
      return snapshot({ status: "paused" });
    });
    store.setPlayer(snapshot());
    store.key("Space");
    expect(store.d.player?.status).toBe("playing");
    await store.idle();
    expect(store.toasts.at(-1)).toMatchObject({ level: "error", text: "engine is gone" });
    expect(calls.map((c) => c.method)).toEqual(["lyrics.get", "player.toggle", "player.state"]);
    expect(store.d.player?.status).toBe("paused");
  });

  test("a failed like puts the heart back", async () => {
    const { store } = stubStore(async (m) => {
      if (m === "library.like") throw new Error("offline");
      return {};
    });
    store.setPlayer(snapshot());
    store.ui.focus = "right";
    store.key("L");
    expect(store.likedOn(track)).toEqual(["spotify", "ytmusic"]);
    await store.idle();
    expect(store.likedOn(track)).toEqual([]);
    expect(store.toasts.at(-1)?.level).toBe("error");
  });

  test("volume and mute apply before the reply", () => {
    const { store, calls } = stubStore(() => new Promise(() => {}));
    store.setPlayer(snapshot());
    store.key("+");
    expect(store.d.player?.volume).toBe(55);
    store.key("m");
    expect(store.d.player?.muted).toBe(true);
    expect(calls.map((c) => c.params)).toContainEqual({ delta: 5 });
    expect(calls.map((c) => c.params)).toContainEqual({ on: true });
  });
});

describe("playback actions against the fake daemon", () => {
  test("Enter plays the liked list from the cursor row", async () => {
    h = await storeWithFake();
    h.store.key("Down");
    h.store.key("Down");
    h.store.key("Enter");
    await h.store.idle();
    expect(h.fake.calls.find((c) => c.method === "player.play")?.params).toEqual({
      target: { liked: true },
      startIndex: 2,
    });
    expect(h.store.toasts.at(-1)?.text).toBe("Playing from Library › Liked songs");
    expect(h.store.d.player?.status).toBe("playing");
  });

  test("a count skips that many tracks (vim 3>)", async () => {
    h = await storeWithFake({ keymap: "vim" });
    h.store.key("3");
    h.store.key(">");
    await h.store.idle();
    expect(methods(h).filter((m) => m === "player.next")).toHaveLength(3);
    expect(h.fake.state.index).toBe(4);
  });

  test("like on the selection toasts the services", async () => {
    h = await storeWithFake();
    // Row 1 is liked: L unlikes it.
    h.store.key("L");
    await h.store.idle();
    expect(h.fake.calls.find((c) => c.method === "library.like")?.params).toMatchObject({
      on: false,
    });
    expect(h.store.toasts.at(-1)?.text).toStartWith("Removed like for “Saltwater Lines”");
  });

  test("a and A queue the selection", async () => {
    h = await storeWithFake();
    h.store.key("S-Down");
    h.store.key("a");
    await h.store.idle();
    const add = h.fake.calls.find((c) => c.method === "queue.add");
    expect(add?.params).toMatchObject({ position: "end" });
    expect((add?.params as { trackIds: number[] }).trackIds).toHaveLength(2);
    expect(h.store.toasts.at(-1)?.text).toBe("Added to queue: 2 tracks");
    expect(h.store.cursor().anchor).toBeNull();
  });
});

describe("queue view", () => {
  test("Del removes upcoming rows, yanks them and names the undo key", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("4");
    expect(s.ui.view.id).toBe("queue");
    s.key("Down"); // Next up, first row (queue index 2)
    s.key("Del");
    await h.store.idle();
    expect(h.fake.calls.find((c) => c.method === "queue.remove")?.params).toEqual({ indices: [2] });
    expect(s.toasts.at(-1)?.text).toBe("Removed 1 from queue (Ctrl-Z to undo)");
    expect(s.ui.yank).toHaveLength(1);
    expect(h.fake.state.queue).toHaveLength(5);

    s.key("C-z");
    await h.store.idle();
    expect(h.fake.state.queue).toHaveLength(6);
  });

  test("the playing row can't be removed", async () => {
    h = await storeWithFake();
    h.store.key("4");
    h.store.key("Del");
    expect(h.store.toasts.at(-1)).toMatchObject({
      level: "warn",
      text: "The playing track can’t be removed — skip it with >",
    });
    expect(methods(h)).not.toContain("queue.remove");
  });

  test("Alt-Down moves an upcoming row and the cursor follows", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("4");
    s.key("Down");
    const before = h.fake.state.queue.slice();
    s.key("A-Down");
    await h.store.idle();
    expect(h.fake.calls.find((c) => c.method === "queue.move")?.params).toEqual({ from: 2, to: 3 });
    expect(h.fake.state.queue[3]).toBe(before[2]!);
    expect(s.currentRow()?.id).toBe("q3");
  });

  test("Enter on an autoplay row appends it and plays it", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("4");
    s.key("End");
    s.key("Enter");
    await h.store.idle();
    const add = h.fake.calls.find((c) => c.method === "queue.add")?.params;
    expect(add).toMatchObject({ position: "end" });
    // The queue isn't rebuilt: the player jumps to the appended item.
    expect(h.fake.calls.find((c) => c.method === "player.play")?.params).toEqual({ index: 6 });
    expect(h.fake.state.queue).toHaveLength(7);
    expect(h.fake.state.index).toBe(6);
  });

  test("paste in the queue goes after the cursor row", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("C-c"); // yank the liked cursor row
    s.key("4");
    s.key("Down");
    s.key("C-v");
    await h.store.idle();
    expect(h.fake.calls.find((c) => c.method === "queue.add")?.params).toMatchObject({
      position: 3,
    });
  });
});

describe("palette, quit, persistence", () => {
  test(": opens the palette; typing ranks; Enter runs", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key(":");
    expect(s.mode).toBe("COMMAND");
    for (const ch of "go queue") s.key(ch === " " ? "Space" : ch);
    s.key("Enter");
    expect(s.ui.overlay).toBeNull();
    expect(s.mode).toBe("NORMAL");
    expect(s.ui.view.id).toBe("queue");
  });

  test("q in the palette quits; the daemon keeps playing", async () => {
    h = await storeWithFake();
    h.store.key(":");
    h.store.key("q");
    h.store.key("Enter");
    expect(h.exits).toEqual([{ code: 0, message: QUIT_MESSAGE }]);
    expect(h.fake.mutations()).toEqual([]);
  });

  test("Q stops the daemon, then exits", async () => {
    h = await storeWithFake();
    h.store.key("Q");
    await h.store.idle();
    expect(methods(h)).toContain("system.shutdown");
    expect(h.exits).toEqual([{ code: 0, message: QUIT_ALL_MESSAGE }]);
  });

  test("the last view is saved and restored", async () => {
    h = await storeWithFake();
    h.store.key("4");
    await h.store.idle();
    expect(h.fake.state.ui.get("ui.last_view")).toBe("queue:");
    h.close();
    h = await storeWithFake({ seed: (st) => st.ui.set("ui.last_view", "queue:") });
    expect(h.store.ui.view).toEqual({ id: "queue", arg: "" });
  });

  test("recent searches persist, newest first, deduplicated", async () => {
    h = await storeWithFake();
    h.store.addRecentSearch("velvet");
    h.store.addRecentSearch("harbor");
    h.store.addRecentSearch("velvet");
    await h.store.idle();
    expect(h.fake.state.ui.get("ui.recent_searches")).toEqual(["velvet", "harbor"]);
  });

  test("a keymap change from config.changed rebuilds the bindings", async () => {
    h = await storeWithFake();
    expect(h.store.engine.keymap).toBe("default");
    await h.client.call("config.set", { key: "ui.keymap", value: "vim" });
    await h.store.idle();
    expect(h.store.engine.keymap).toBe("vim");
    h.store.key("j");
    expect(h.store.cursor().cur).toBe(1);
  });
});

describe("panes and help", () => {
  test("Tab cycles visible panes; Enter on the sidebar opens the entry", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("S-Tab");
    expect(s.ui.focus).toBe("side");
    s.key("Home");
    s.key("Down"); // skips the LIBRARY header
    expect(s.ui.sideIdx).toBe(2);
    s.key("Down");
    s.key("Enter");
    expect(s.ui.view.id).toBe("albums");
    expect(s.ui.focus).toBe("main");
    s.key("Tab");
    expect(s.ui.focus).toBe("right");
    s.key("Tab");
    expect(s.ui.focus).toBe("side");
  });

  test("help is searchable", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("?");
    s.key("/");
    for (const ch of "quit") s.key(ch);
    const o = s.ui.overlay;
    expect(o).toMatchObject({ kind: "help", query: "quit" });
    s.key("Enter");
    s.key("Esc"); // clears the query first
    expect(s.ui.overlay).toMatchObject({ kind: "help", query: "" });
    s.key("Esc");
    expect(s.ui.overlay).toBeNull();
  });
});

describe("paged liked list", () => {
  test("windows of 200 are fetched as rows become visible", async () => {
    const total = 1000;
    const { store, calls } = stubStore(async (m, p) => {
      if (m !== "library.tracks") return {};
      const { offset = 0, limit = 100 } = p as { offset?: number; limit?: number };
      const n = Math.max(0, Math.min(limit, total - offset));
      return {
        total,
        items: Array.from({ length: n }, (_, i) => ({
          index: offset + i,
          track: { ...track, id: offset + i + 1 },
          likedAt: 0,
        })),
      };
    });
    const ctx = store.ctx();
    likedView.enter!(ctx);
    await store.idle();
    expect(store.rows()).toHaveLength(total);
    expect(store.rows()[450]?.type).toBe("loading");
    likedView.visible!(ctx, 450, 480);
    likedView.visible!(ctx, 450, 480);
    await store.idle();
    expect(store.rows()[450]?.type).toBe("track");
    const offsets = calls
      .filter((c) => c.method === "library.tracks")
      .map((c) => (c.params as { offset: number }).offset);
    expect(offsets).toEqual([0, 400]);
  });
});
