import { describe, expect, test } from "bun:test";
import {
  type EngineOptions,
  KeymapEngine,
  PENDING_EXPIRY_MS,
  type SetTimer,
  WHICH_KEY_DELAY_MS,
} from "../../../../src/tui/keymap/engine.ts";
import type { ActionId, EngineState, KeymapName } from "../../../../src/tui/keymap/types.ts";

/** Deterministic clock: timers fire only from `advance`. */
function fakeClock() {
  let t = 0;
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const setTimer: SetTimer = (fn, ms) => {
    const x = { at: t + ms, fn, live: true };
    timers.push(x);
    return () => {
      x.live = false;
    };
  };
  return {
    now: () => t,
    setTimer,
    pending: () => timers.filter((x) => x.live).length,
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const next = timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        t = next.at;
        next.live = false;
        next.fn();
      }
      t = end;
    },
  };
}

function setup(keymap: KeymapName, opts: Partial<EngineOptions> = {}) {
  const clock = fakeClock();
  const states: EngineState[] = [];
  const engine = new KeymapEngine({
    keymap,
    now: clock.now,
    setTimer: clock.setTimer,
    onChange: (s) => states.push(s),
    ...opts,
  });
  const feed = (...keys: string[]) => keys.flatMap((k) => engine.feed(k));
  return { engine, clock, states, feed };
}

describe("counts", () => {
  test("vim 5j moves five", () => {
    const { engine, feed } = setup("vim");
    expect(feed("5")).toEqual([]);
    expect(engine.state.count).toBe("5");
    expect(feed("j")).toEqual([{ action: "down", count: 5 }]);
    expect(engine.state.count).toBe("");
  });

  test("vim 3> skips three tracks", () => {
    expect(setup("vim").feed("3", ">")).toEqual([{ action: "next", count: 3 }]);
  });

  test("0 continues a count: 10j", () => {
    expect(setup("vim").feed("1", "0", "j")).toEqual([{ action: "down", count: 10 }]);
  });

  test("0 alone is unbound in vim", () => {
    const { engine, feed } = setup("vim");
    expect(feed("0")).toEqual([]);
    expect(engine.state.count).toBe("");
    expect(engine.state.hint).toBe("0 isn’t bound in the vim keymap — press ? for help");
  });

  test("a count carries across a prefix: 3gg", () => {
    expect(setup("vim").feed("3", "g", "g")).toEqual([{ action: "top", count: 3 }]);
  });

  test("Esc clears a count without cancelling; the next Esc cancels", () => {
    const { engine, feed } = setup("vim");
    feed("4");
    expect(feed("Esc")).toEqual([]);
    expect(engine.state.count).toBe("");
    expect(feed("Esc")).toEqual([{ action: "cancel", count: 1 }]);
  });

  test("default digits are view keys, not counts", () => {
    expect(setup("default").feed("5", "Down")).toEqual([
      { action: "view:downloads", count: 1 },
      { action: "down", count: 1 },
    ]);
  });

  test("helix digits are unbound", () => {
    const { engine, feed } = setup("helix");
    expect(feed("3")).toEqual([]);
    expect(engine.state.hint).toBe("3 isn’t bound in the helix keymap — press ? for help");
    expect(feed("j")).toEqual([{ action: "down", count: 1 }]);
  });
});

describe("prefixes and which-key", () => {
  test("which-key appears after 300 ms with names and continuations", () => {
    const { engine, clock, feed } = setup("vim");
    expect(feed("g")).toEqual([]);
    expect(engine.state.pending).toEqual(["g"]);
    clock.advance(WHICH_KEY_DELAY_MS - 1);
    expect(engine.state.whichKey).toBeNull();
    clock.advance(1);
    const wk = engine.state.whichKey;
    expect(wk?.prefix).toEqual(["g"]);
    expect(wk?.name).toBe("goto");
    expect(wk?.items).toEqual([
      { key: "g", label: "Top" },
      { key: "s", label: "Search" },
      { key: "l", label: "Liked songs" },
      { key: "p", label: "Playlists" },
      { key: "q", label: "Queue" },
      { key: "d", label: "Downloads" },
      { key: "a", label: "Accounts" },
      { key: "c", label: "Settings" },
      { key: "r", label: "Sync review" },
      { key: "b", label: "Albums" },
      { key: "t", label: "Artists" },
      { key: "f", label: "Local files" },
    ]);
    expect(feed("q")).toEqual([{ action: "view:queue", count: 1 }]);
    expect(engine.state.whichKey).toBeNull();
    expect(engine.state.pending).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  test("a key before 300 ms never shows which-key", () => {
    const { clock, states, feed } = setup("vim");
    feed("g");
    clock.advance(100);
    feed("g");
    clock.advance(5000);
    expect(states.some((s) => s.whichKey)).toBe(false);
  });

  test("a pending prefix expires after 2.5 s", () => {
    const { engine, clock, feed } = setup("vim");
    feed("5", "g");
    clock.advance(PENDING_EXPIRY_MS - 1);
    expect(engine.state.pending).toEqual(["g"]);
    clock.advance(1);
    expect(engine.state).toMatchObject({ pending: [], count: "", whichKey: null });
    // A fresh g starts a new prefix rather than completing g g.
    expect(feed("g")).toEqual([]);
    expect(engine.state.pending).toEqual(["g"]);
  });

  test("expiry uses the clock even when a timer is late", () => {
    let t = 0;
    const e = new KeymapEngine({ keymap: "vim", now: () => t, setTimer: () => () => {} });
    e.feed("g");
    t = PENDING_EXPIRY_MS;
    expect(e.feed("g")).toEqual([]);
    expect(e.state.pending).toEqual(["g"]);
  });

  test("Esc clears a pending prefix without dispatching cancel", () => {
    const { engine, clock, feed } = setup("vim");
    feed("g");
    clock.advance(WHICH_KEY_DELAY_MS);
    expect(feed("Esc")).toEqual([]);
    expect(engine.state).toMatchObject({ pending: [], whichKey: null });
    expect(clock.pending()).toBe(0);
  });

  test("an unbound continuation shows the full sequence in the hint", () => {
    const { engine, feed } = setup("vim");
    expect(feed("g", "z")).toEqual([]);
    expect(engine.state.pending).toEqual([]);
    expect(engine.state.hint).toBe("g z isn’t bound in the vim keymap — press ? for help");
  });

  test.each<[KeymapName, string, string]>([
    ["vim", "\\", "leader"],
    ["vim", "d", "delete"],
    ["vim", "y", "yank"],
    ["helix", "Space", "space menu"],
    ["helix", "g", "goto"],
  ])("%s %p is called %p", (keymap, key, name) => {
    const { engine, clock, feed } = setup(keymap);
    feed(key);
    clock.advance(WHICH_KEY_DELAY_MS);
    expect(engine.state.whichKey?.name).toBe(name);
  });

  test("vim leader menu lists its continuations", () => {
    const { engine, clock, feed } = setup("vim");
    feed("\\");
    clock.advance(WHICH_KEY_DELAY_MS);
    expect(engine.state.whichKey?.items).toEqual([
      { key: "l", label: "Lyrics" },
      { key: "f", label: "Fix match" },
      { key: "d", label: "Download" },
      { key: "D", label: "Discord private mode" },
    ]);
    expect(feed("l")).toEqual([{ action: "lyrics", count: 1 }]);
  });

  test("helix Space menu plays and pauses with Space p", () => {
    expect(setup("helix").feed("Space", "p")).toEqual([{ action: "toggle", count: 1 }]);
  });

  test("the default keymap has no prefixes", () => {
    const { engine, clock, feed } = setup("default");
    for (const k of ["g", "d", "y", "x", "u"]) {
      expect(feed(k)).toEqual([]);
      expect(engine.state.pending).toEqual([]);
      expect(engine.state.hint).toBe(`${k} isn’t bound in the default keymap — press ? for help`);
    }
    expect(clock.pending()).toBe(0);
  });

  test("the hint is cleared by the next key", () => {
    const { engine, feed } = setup("default");
    feed("x");
    feed("Down");
    expect(engine.state.hint).toBeNull();
  });
});

describe("leader", () => {
  test("leader Space moves play/pause to \\ \\", () => {
    const { engine, clock, feed } = setup("vim", { leader: "Space" });
    expect(engine.leader).toBe("Space");
    expect(feed("Space", "l")).toEqual([{ action: "lyrics", count: 1 }]);
    feed("Space");
    clock.advance(WHICH_KEY_DELAY_MS);
    expect(engine.state.whichKey?.name).toBe("leader");
    feed("Esc");
    expect(feed("\\", "\\")).toEqual([{ action: "toggle", count: 1 }]);
    expect(engine.bindingsFor("toggle")).toEqual([["\\", "\\"]]);
  });

  test("the override file's leader applies; the constructor's wins", () => {
    const overrides = { leader: ",", layers: {} };
    expect(setup("vim", { overrides }).feed(",", "f")).toEqual([{ action: "fixMatch", count: 1 }]);
    const { engine } = setup("vim", { overrides, leader: "Space" });
    expect(engine.leader).toBe("Space");
  });

  test("default and helix have no leader", () => {
    expect(setup("default").engine.leader).toBeUndefined();
    expect(setup("helix").engine.leader).toBeUndefined();
  });
});

describe("selection modes", () => {
  test.each<[string, ActionId]>([
    ["d", "remove"],
    ["x", "remove"],
    ["y", "yank"],
    ["a", "addEnd"],
    ["A", "addNext"],
    ["D", "download"],
    ["L", "like"],
  ])("VISUAL %p acts at once and returns to NORMAL", (key, action) => {
    const { engine, feed } = setup("vim");
    engine.setMode("VISUAL");
    expect(feed(key)).toEqual([{ action, count: 1, endsSelection: true }]);
    expect(engine.state.mode).toBe("NORMAL");
    expect(engine.state.pending).toEqual([]);
  });

  test("VISUAL motions extend and stay in VISUAL, with counts", () => {
    const { engine, feed } = setup("vim");
    engine.setMode("VISUAL");
    expect(feed("3", "j")).toEqual([{ action: "down", count: 3 }]);
    expect(feed("g", "g")).toEqual([{ action: "top", count: 1 }]);
    expect(engine.state.mode).toBe("VISUAL");
  });

  test("helix SELECT: x removes instead of extending; ; collapses and stays", () => {
    const { engine, feed } = setup("helix");
    engine.setMode("SELECT");
    expect(feed(";")).toEqual([{ action: "collapse", count: 1 }]);
    expect(engine.state.mode).toBe("SELECT");
    expect(feed("x")).toEqual([{ action: "remove", count: 1, endsSelection: true }]);
    expect(engine.state.mode).toBe("NORMAL");
    expect(feed("x")).toEqual([{ action: "extendLine", count: 1 }]);
  });

  test("NORMAL d in vim stays a prefix", () => {
    const { engine, feed } = setup("vim");
    expect(feed("d")).toEqual([]);
    expect(engine.state.pending).toEqual(["d"]);
    expect(feed("d")).toEqual([{ action: "remove", count: 1 }]);
  });
});

describe("engine API", () => {
  test("INSERT and COMMAND keys are ignored", () => {
    const { engine, states, feed } = setup("vim");
    engine.setMode("INSERT");
    const n = states.length;
    expect(feed("j", "g", "Esc")).toEqual([]);
    engine.setMode("COMMAND");
    expect(feed("q")).toEqual([]);
    expect(states.length).toBe(n + 1);
  });

  test("setMode drops a pending prefix", () => {
    const { engine, clock, feed } = setup("vim");
    feed("2", "g");
    engine.setMode("VISUAL");
    expect(engine.state).toMatchObject({ mode: "VISUAL", pending: [], count: "" });
    expect(clock.pending()).toBe(0);
  });

  test("setKeymap rebuilds bindings and returns to NORMAL", () => {
    const { engine, feed } = setup("default");
    engine.setMode("VISUAL");
    engine.setKeymap("helix");
    expect(engine.keymap).toBe("helix");
    expect(engine.state.mode).toBe("NORMAL");
    expect(feed("Space", "p")).toEqual([{ action: "toggle", count: 1 }]);
  });

  test("bindingsFor lists sequences in table order", () => {
    expect(setup("default").engine.bindingsFor("volUp")).toEqual([["+"], ["="]]);
    expect(setup("vim").engine.bindingsFor("lyrics")).toEqual([["\\", "l"]]);
    expect(setup("helix").engine.bindingsFor("toggle")).toEqual([["Space", "p"]]);
    expect(setup("vim").engine.bindingsFor("remove")).toEqual([["d", "d"], ["x"], ["d"]]);
    expect(setup("default").engine.bindingsFor("visual")).toEqual([]);
  });

  test("state is a stable snapshot between changes", () => {
    const { engine, feed } = setup("vim");
    const a = engine.state;
    expect(engine.state).toBe(a);
    feed("g");
    expect(engine.state).not.toBe(a);
    expect(a.pending).toEqual([]);
  });

  test("dispose cancels timers", () => {
    const { engine, clock, feed } = setup("vim");
    feed("g");
    engine.dispose();
    expect(clock.pending()).toBe(0);
  });
});
