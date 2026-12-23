import { afterEach, describe, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import type { RpcClient } from "../../../src/ipc/client.ts";
import type { ArtView } from "../../../src/ipc/protocol.ts";
import { Canvas } from "../../../src/tui/components/canvas.ts";
import { paint } from "../../../src/tui/components/screen.ts";
import type { ImageCaps } from "../../../src/tui/images/types.ts";
import type { KeymapName } from "../../../src/tui/keymap/index.ts";
import type { Store } from "../../../src/tui/store/index.ts";
import { runCommand } from "../../../src/tui/store/input.ts";
import { paletteCommands } from "../../../src/tui/store/palette.ts";
import { GLYPHS } from "../../../src/tui/theme/glyphs.ts";
import { builtinTheme } from "../../../src/tui/theme/themes.ts";
import type { FakeDaemonOptions } from "../../fakes/daemon.ts";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";
import { Recorder, record } from "./paint.ts";

/** The Zen layout: where keys and clicks lead, what the frames look like at rest and half way, and what it costs. */

let h: Harness;
let t: TestRendererSetup | undefined;
afterEach(() => {
  t?.renderer.destroy();
  t = undefined;
  h.close();
});

type StoreOpts = NonNullable<Parameters<typeof storeWithFake>[0]>;
interface Opts {
  width?: number;
  height?: number;
  keymap?: KeymapName;
  seed?: FakeDaemonOptions["seed"];
  deps?: StoreOpts["deps"];
  client?: StoreOpts["client"];
}

/** A store in Zen, 47 s into the playing track, with every start-up transition over. */
async function zen(opts: Opts = {}): Promise<Store> {
  h = await storeWithFake({
    ...opts,
    seed: (st) => {
      st.config.ui.mode = "zen";
      st.status = "playing";
      st.positionMs = 47_000;
      opts.seed?.(st);
    },
  });
  const s = h.store;
  s.setPlayer({ ...s.d.player!, positionMs: 47_000, sampledAt: h.clock.t });
  await rest(s);
  return s;
}

/** Let covers load and every transition end; the song stays where it is. */
async function rest(s: Store): Promise<void> {
  const p = { ...s.d.player! };
  const pos = s.position();
  for (let i = 0; i < 4; i++) {
    record(s);
    await s.art.settled();
    await s.idle();
    h.clock.advance(1000);
  }
  if (p.track) s.setPlayer({ ...s.d.player!, positionMs: pos, sampledAt: h.clock.t });
  s.toasts = [];
}

const frame = (s: Store) => record(s).frame();
const place = (s: Store) => `${s.zen.scene}/${s.zen.focus}`;
const calls = (method: string) =>
  h.fake.calls.filter((c) => c.method === method).map((c) => c.params);

/** Keys per keymap for the same move. */
const KEYS: Record<KeymapName, { left: string; right: string; up: string; down: string }> = {
  default: { left: "Left", right: "Right", up: "Up", down: "Down" },
  vim: { left: "h", right: "l", up: "k", down: "j" },
  helix: { left: "h", right: "l", up: "k", down: "j" },
};

describe.each(["default", "vim", "helix"] as const)("navigation, %s keymap", (keymap) => {
  const k = KEYS[keymap];

  test("left is the library, right is what plays next; the same way back", async () => {
    const s = await zen({ keymap });
    expect(place(s)).toBe("stage/stage");
    s.key(k.left);
    expect(place(s)).toBe("stage/drawer");
    s.key(k.right);
    expect(place(s)).toBe("stage/stage");
    s.key(k.right);
    expect(place(s)).toBe("stage/upnext");
    s.key(k.left);
    expect(place(s)).toBe("stage/stage");
    for (const open of [k.left, k.right]) {
      s.key(open);
      s.key("Esc");
      expect(place(s)).toBe("stage/stage");
    }
    s.key("Esc");
    expect(place(s)).toBe("stage/stage");
  });

  test("the drawer opens a view over the dock; right, Esc and the drawer lead on from there", async () => {
    const s = await zen({ keymap });
    s.key(k.left);
    s.key(k.down); // Search → Liked songs, past the LIBRARY heading
    s.key("Enter");
    await s.idle();
    expect([place(s), s.ui.view.id]).toEqual(["browse/browse", "liked"]);
    s.key(k.down);
    expect(s.cursor().cur).toBe(1);
    s.key(k.left);
    expect(place(s)).toBe("browse/drawer");
    expect(s.zen.drawerItems()[s.zen.drawerIdx]!.label).toBe("Liked songs");
    s.key(k.right);
    expect(place(s)).toBe("browse/browse");
    s.key(k.right);
    expect(place(s)).toBe("stage/stage");
    s.goView({ id: "liked", arg: "" });
    s.key("Esc");
    expect(place(s)).toBe("stage/stage");
  });

  test("a view that uses left and right keeps them", async () => {
    const s = await zen({ keymap });
    s.goView({ id: "settings", arg: "" });
    s.cursor().cur = s.rows().findIndex((r) => r.type === "item" && r.id === "ui.zen.hints");
    s.key(k.right);
    await s.idle();
    expect(place(s)).toBe("browse/browse");
    expect(calls("config.set")).toEqual([{ key: "ui.zen.hints", value: "always" }]);
  });

  test("on the stage up and down are the volume; Z is the classic layout with the same view", async () => {
    const s = await zen({ keymap });
    s.key(k.up);
    s.key(k.up);
    s.key(k.down);
    await s.idle();
    expect(h.fake.state.volume).toBe(75);
    s.goView({ id: "albums", arg: "" });
    s.key("Z");
    expect(s.zen.on).toBe(false);
    expect([s.ui.view.id, s.ui.focus]).toEqual(["albums", "main"]);
    expect(frame(s)).toContain("┏━ Albums");
    s.key("Z");
    expect(place(s)).toBe("stage/stage");
    // For this session only: nothing is written.
    expect(calls("config.set")).toEqual([]);
  });
});

describe("keys", () => {
  test("Esc takes away one thing at a time", async () => {
    const s = await zen();
    s.key("l"); // lyrics
    s.key("Right"); // up next
    s.key("i"); // details
    s.toast("broken", "error");
    const state = () => [s.toasts.length, s.zen.details, s.zen.upNextOpen, s.zen.lyricsFocus];
    expect(state()).toEqual([1, true, true, true]);
    s.key("Esc");
    expect(state()).toEqual([0, true, true, true]);
    s.key("Esc");
    expect(state()).toEqual([0, false, true, true]);
    s.key("Esc");
    expect(state()).toEqual([0, false, false, true]);
    s.key("Esc");
    expect(state()).toEqual([0, false, false, false]);
  });

  test("Esc in a view first drops its selection and filter", async () => {
    const s = await zen();
    s.key("2");
    await s.idle();
    s.key("/");
    for (const ch of "lumen") s.key(ch);
    s.key("Enter");
    s.key("S-Down");
    s.key("Esc");
    expect(s.cursor().anchor).toBeNull();
    s.key("Esc");
    expect([s.ui.filter, place(s)]).toEqual(["", "browse/browse"]);
    s.key("Esc");
    expect(place(s)).toBe("stage/stage");
  });

  test("Tab walks the controls, Enter and Space press the one it is on, Esc lets go", async () => {
    const s = await zen();
    s.key("Tab");
    expect(s.zen.control).toBe("play");
    s.key("S-Tab");
    expect(s.zen.control).toBe("details");
    s.key("Enter");
    expect(s.zen.details).toBe(true);
    s.key("Space");
    expect(s.zen.details).toBe(false);
    for (let i = 0; i < 6; i++) s.key("Tab");
    expect(s.zen.control).toBe("repeat");
    s.key("Enter");
    await s.idle();
    expect(h.fake.state.repeat).toBe("one");
    s.key("Esc");
    expect(s.zen.control).toBeNull();
    s.key("Enter");
    await s.idle();
    expect(h.fake.state.status).toBe("paused");
  });

  test("/ searches from the stage and filters the drawer", async () => {
    const s = await zen();
    s.key("/");
    expect([place(s), s.ui.view.id, s.mode]).toEqual(["browse/browse", "search", "INSERT"]);
    s.key("Esc");
    s.key("Esc");
    s.key("Left");
    s.key("/");
    for (const ch of "gym") s.key(ch);
    h.clock.advance(1000);
    expect(frame(s)).toContain("/ gym");
    expect(s.zen.drawerItems().map((it) => it.label)).toEqual(["Gym Mix"]);
    s.key("Enter");
    await s.idle();
    expect([place(s), s.ui.view.id]).toEqual(["browse/browse", "playlist"]);
    s.key("Left");
    expect(s.zen.drawerItems().length).toBeGreaterThan(10);
  });

  test("up next plays, removes and reorders like the Queue view", async () => {
    const s = await zen();
    const [a, b, c] = s.zen.upNext().map((it) => it.track.title);
    s.key("Right");
    s.key("A-Down");
    await s.idle();
    expect(
      s.zen
        .upNext()
        .slice(0, 2)
        .map((it) => it.track.title),
    ).toEqual([b!, a!]);
    expect(s.zen.upIdx).toBe(1);
    s.key("Del");
    await s.idle();
    expect(s.zen.upNext()[1]!.track.title).toBe(c!);
    s.key("Up");
    s.key("Enter");
    await s.idle();
    expect(s.d.player!.track!.title).toBe(b!);
    // Past the queue come autoplay's suggestions: playing one appends it.
    const auto = s.zen.upNext().findIndex((it) => "autoplay" in it.data);
    for (let i = 0; i < auto; i++) s.key("Down");
    const title = s.zen.upNext()[auto]!.track.title;
    s.key("Enter");
    await s.idle();
    expect(s.d.player!.track!.title).toBe(title);
  });

  test("selection keys do nothing without a list in front", async () => {
    const s = await zen({ keymap: "vim" });
    s.key("V");
    expect([s.mode, place(s)]).toEqual(["NORMAL", "stage/stage"]);
  });

  test("L on the stage likes the playing track, whatever a view had selected", async () => {
    const s = await zen();
    s.key("2");
    await s.idle();
    s.key("Down");
    s.key("Esc");
    s.key("L");
    await s.idle();
    expect(calls("library.like")).toEqual([{ trackIds: [s.d.player!.track!.id], on: true }]);
  });

  test("the palette and Lyrics lead to the right place", async () => {
    const s = await zen();
    const run = (label: string) =>
      runCommand(
        s,
        paletteCommands(s).find((c) => c.label === label),
      );
    run("Go to Queue");
    expect([place(s), s.ui.view.id]).toEqual(["browse/browse", "queue"]);
    run("Lyrics");
    expect([place(s), s.zen.lyricsFocus, s.ui.view.id]).toEqual(["stage/stage", true, "queue"]);
    run("Switch between Zen and Classic");
    expect(s.zen.on).toBe(false);
  });
});

describe("switching from outside", () => {
  test("wv ui and a config change switch the layout", async () => {
    const s = await zen();
    expect(await h.client.call("ui.mode", { mode: "classic" })).toEqual({ open: true });
    await s.idle();
    expect(s.zen.on).toBe(false);
    expect(s.toasts.at(-1)!.text).toBe("Classic layout · Z switches back");
    await h.client.call("config.set", { key: "ui.mode", value: "zen" });
    await s.idle();
    // The config already said zen, so nothing tells this TUI apart from one that never left it.
    expect(s.zen.on).toBe(true);
  });

  test("a daemon that doesn't know the topic still serves the rest", async () => {
    h = await storeWithFake({
      seed: (st) => void (st.config.ui.mode = "zen"),
      client: (c: RpcClient) => ({
        call: c.call.bind(c) as RpcClient["call"],
        subscribe: (topics, handler) =>
          topics.includes("ui.mode")
            ? Promise.reject(new Error("topics.0: unknown topic"))
            : c.subscribe(topics, handler),
      }),
    });
    await h.client.call("player.next", {});
    await h.store.idle();
    expect(h.store.d.player!.track!.title).toBe("Undertow");
    expect(h.store.toasts).toEqual([]);
  });

  test("starting on the Search view doesn't start typing behind the stage", async () => {
    const s = await zen({ seed: (st) => void st.ui.set("ui.last_view", "search:") });
    expect([s.ui.view.id, s.mode, place(s)]).toEqual(["search", "NORMAL", "stage/stage"]);
  });
});

describe("motion", () => {
  test("handles, toggles and hints fade once nothing happens, and come back with any key", async () => {
    const s = await zen();
    s.key("m");
    h.clock.advance(1000);
    s.toasts = [];
    expect(frame(s)).toContain("› library");
    h.clock.advance(3300);
    expect(s.zen.busy()).toBe(true);
    h.clock.advance(1000);
    let f = frame(s);
    for (const gone of ["library", "up next", "shuffle", "Spotify"]) expect(f).not.toContain(gone);
    expect(f).toContain("Harbor Lights at 4AM");
    s.key("m");
    h.clock.advance(200);
    f = frame(s);
    expect(f).toContain("› library");
    expect(f).toContain("⇄ shuffle");
  });

  test.each([
    ["always", true],
    ["never", false],
  ] as const)("ui.zen.hints = %s", async (hints, shown) => {
    const s = await zen({ seed: (st) => void (st.config.ui.zen.hints = hints) });
    h.clock.advance(60_000);
    expect(frame(s).includes("› library")).toBe(shown);
  });

  test("an open panel keeps them", async () => {
    const s = await zen();
    s.key("Right");
    h.clock.advance(60_000);
    expect(frame(s)).toContain("⇄ shuffle");
  });

  test("reduce_motion: every change is there at once, and nothing hides", async () => {
    const s = await zen({ seed: (st) => void (st.config.ui.reduce_motion = true) });
    for (const key of ["Left", "Right", "Right", "Left", "2", "Esc", "l", ">", "i", "Z", "Z"]) {
      s.key(key);
      record(s);
      expect(s.zen.busy()).toBe(false);
      await s.idle();
    }
    h.clock.advance(60_000);
    expect(frame(s)).toContain("› library");
    s.key("Left");
    expect(frame(s)).toContain("wv library");
  });

  test("the cover flies between the stage and the dock", async () => {
    const s = await zen({ deps: { images: caps("kitty") } });
    const box = () => {
      const lines = frame(s).split("\n");
      const at = lines.flatMap((l, y) => (l.includes("\u{10eeee}") ? [y] : []));
      const row = [...new Intl.Segmenter().segment(lines[at[0]!]!)].map((x) => x.segment);
      const cols = row.flatMap((c, x) => (c.startsWith("\u{10eeee}") ? [x] : []));
      return { x: cols[0]!, y: at[0]!, w: cols.length, h: at.length };
    };
    const stage = box();
    expect(stage).toEqual({ x: 42, y: 4, w: 36, h: 18 });
    s.key("2");
    const seen = [stage];
    for (let i = 0; i < 7; i++) {
      h.clock.advance(66);
      seen.push(box());
    }
    expect(seen.at(-1)).toEqual({ x: 2, y: 33, w: 6, h: 3 });
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i]!.w).toBeLessThanOrEqual(seen[i - 1]!.w);
      expect(seen[i]!.y).toBeGreaterThanOrEqual(seen[i - 1]!.y);
    }
    expect(new Set(seen.map((b) => b.w)).size).toBeGreaterThan(4);
  });

  test("a new cover wipes over the old one from the left once it is loaded", async () => {
    const s = await zen({
      deps: { images: caps("kitty") },
      // The next track is on another album, with its own cover file.
      seed: (st) => void st.queue.splice(2, 0, 20),
      client: (c) => ({
        subscribe: c.subscribe.bind(c),
        call: (async (method: string, params: unknown) => {
          const r = await (c.call as (m: string, p: unknown) => Promise<unknown>)(method, params);
          if (method !== "art.get") return r;
          const view = r as ArtView;
          const path = view.path.replace(".png", `-${view.trackId}.png`);
          await Bun.write(path, Bun.file(view.path));
          return { ...view, path };
        }) as RpcClient["call"],
      }),
    });
    /** Image ids (foregrounds) of the cover's first row. */
    const ids = () => {
      const rec = new Recorder(s.W, s.H);
      const fgs: string[] = [];
      const draw = rec.drawText.bind(rec);
      let y0 = -1;
      rec.drawText = (text, x, y, fg, bg) => {
        if (text.startsWith("\u{10eeee}")) {
          if (y0 < 0) y0 = y;
          if (y === y0) {
            const id = fg.toInts().slice(0, 3).join();
            fgs.push(...Array.from({ length: Bun.stringWidth(text) }, (_, i) => `${x + i}:${id}`));
          }
        }
        draw(text, x, y, fg, bg);
      };
      record(s, rec);
      return fgs
        .sort((a, b) => Number.parseInt(a) - Number.parseInt(b))
        .map((v) => v.split(":")[1]!);
    };
    const [old] = ids();
    await h.client.call("player.next", {});
    await s.idle();
    expect(new Set(ids())).toEqual(new Set([old!])); // the new one isn't there yet
    await s.art.settled();
    ids();
    h.clock.advance(225);
    const half = ids();
    expect(half).toHaveLength(36);
    expect(new Set(half).size).toBe(2);
    expect(half.at(-1)).toBe(old!);
    expect(half.indexOf(old!)).toBe(18);
    h.clock.advance(300);
    expect(new Set(ids())).toEqual(new Set([half[0]!]));
  });

  test("over SSH frames come at half the rate and the background changes in a few steps", async () => {
    const s = await zen({ deps: { env: { SSH_CONNECTION: "1" } } });
    expect(s.zen.frameMs).toBe(66);
    s.theme = builtinTheme("wave-light");
    record(s);
    const tops = new Set<string>();
    for (let i = 0; i <= 30; i++) {
      tops.add(s.zen.palette().top);
      h.clock.advance(33);
    }
    expect(tops.size).toBeGreaterThan(2);
    expect(tops.size).toBeLessThanOrEqual(5);
  });

  test("the App repaints fast only while something moves", async () => {
    // Real time: the clock under test is the App's own.
    const s = await zen({ deps: { now: Date.now, setTimer: undefined } });
    s.setPlayer({ ...s.d.player!, status: "paused" });
    t = await renderFrame(s, 120, 36);
    await Bun.sleep(1100); // the background's crossfade
    let frames = 0;
    const stop = s.subscribe(() => void frames++);
    await Bun.sleep(300);
    expect(frames).toBeLessThanOrEqual(1);
    s.key("Left");
    await Bun.sleep(300);
    expect(frames).toBeGreaterThan(4);
    const after = frames;
    await Bun.sleep(400);
    expect(frames - after).toBeLessThanOrEqual(2);
    stop();
  });
});

const caps = (protocol: ImageCaps["protocol"]): ImageCaps => ({
  protocol,
  tmux: false,
  detail: "",
  cell: { width: 8, height: 16 },
});

describe("art", () => {
  test("one request per track, whatever size the cover is drawn at", async () => {
    const s = await zen({ deps: { images: caps("halfblock") } });
    s.key("2");
    for (let i = 0; i < 6; i++) {
      h.clock.advance(80);
      expect(frame(s)).toContain("▀");
    }
    s.resize(80, 24);
    await rest(s);
    expect(calls("art.get")).toEqual([{ trackId: 2, width: 288, height: 288 }]);
  });

  test("with images off the cover still gives the colours; show_art = false draws none", async () => {
    let s = await zen();
    expect(s.zen.palette().accent).not.toBe(s.theme.accent as never);
    expect(frame(s)).toContain("TM"); // Tidal Memory's initials
    h.close();
    s = await zen({ seed: (st) => void (st.config.ui.show_art = false) });
    expect(frame(s)).not.toContain("TM");
    expect(frame(s)).toContain("Harbor Lights at 4AM");
  });

  test("ui.zen.background = theme keeps the theme's colours", async () => {
    const s = await zen({ seed: (st) => void (st.config.ui.zen.background = "theme") });
    expect(s.zen.palette()).toMatchObject({ top: s.theme.surface, bottom: s.theme.bg });
  });

  test("sixel shows at rest, half-blocks while something moves or covers it", async () => {
    const s = await zen({ deps: { images: caps("sixel") } });
    const images = () => {
      const rec = new Recorder(s.W, s.H);
      let n = 0;
      rec.drawImage = () => {
        n++;
        return true;
      };
      paint(new Canvas(rec, s.theme, s.W, s.H), s);
      return n;
    };
    expect(images()).toBe(1);
    s.key("Left");
    h.clock.advance(100);
    expect(images()).toBe(0);
    expect(frame(s)).toContain("▀");
    await rest(s);
    expect(images()).toBe(1);
    s.key("i"); // the details card lies over it
    expect(images()).toBe(0);
  });
});

describe("mouse", () => {
  async function open(opts: Opts = {}): Promise<Store> {
    const s = await zen(opts);
    t = await renderFrame(s, opts.width ?? 120, opts.height ?? 36);
    await rest(s);
    await t.renderOnce();
    return s;
  }
  /** Where `text` is, with the controls shown as they are for anyone who moves the mouse. */
  async function find(text: string): Promise<[number, number]> {
    h.store.zen.wake();
    h.clock.advance(200);
    await t!.renderOnce();
    const lines = t!.captureCharFrame().split("\n");
    const y = lines.findIndex((l) => l.includes(text));
    if (y < 0) throw new Error(`"${text}" isn't on screen:\n${lines.join("\n")}`);
    return [lines[y]!.indexOf(text), y];
  }
  const click = async (text: string) => {
    await t!.mockMouse.click(...(await find(text)));
    await h.store.idle();
  };

  test("handles, controls, dock and drawer", async () => {
    const s = await open();
    await click("› library");
    expect(place(s)).toBe("stage/drawer");
    await rest(s);
    await click("Albums");
    expect([place(s), s.ui.view.id]).toEqual(["browse/browse", "albums"]);
    await rest(s);
    await click("now playing ›");
    expect(place(s)).toBe("stage/stage");
    await rest(s);
    await click("up next ‹");
    expect(place(s)).toBe("stage/upnext");
    await click("≡ up next");
    expect(place(s)).toBe("stage/stage");
    await click("⇄ shuffle");
    expect(h.fake.state.shuffle).toBe(true);
    await click("♡");
    expect(calls("library.like")).toEqual([{ trackIds: [2], on: true }]);
  });

  test("the wheel over the stage is the volume, over the bar it seeks", async () => {
    const s = await open({ seed: (st) => void (st.status = "paused") });
    await t!.mockMouse.scroll(60, 10, "up");
    await t!.mockMouse.scroll(60, 10, "up");
    h.clock.advance(100);
    await s.idle();
    expect(calls("player.volume")).toEqual([{ value: 80 }]);
    const [x, y] = await find("0:47");
    const before = s.position();
    await t!.mockMouse.scroll(x + 20, y, "up");
    expect(s.position() - before).toBe(5000);
  });

  test("dragging the bar shows the time and seeks on release", async () => {
    const s = await open();
    const [x, y] = await find("●");
    await t!.mockMouse.pressDown(x, y);
    await t!.mockMouse.moveTo(x + 10, y);
    await t!.renderOnce();
    expect(s.ui.dragSeek).not.toBeNull();
    expect(calls("player.seek")).toEqual([]);
    await t!.mockMouse.release(x + 10, y);
    await s.idle();
    expect(s.ui.dragSeek).toBeNull();
    expect(calls("player.seek")).toHaveLength(1);
  });

  test("moving the mouse brings the controls back and lights the one under it", async () => {
    const s = await open();
    h.clock.advance(10_000);
    h.clock.advance(1000);
    await t!.renderOnce();
    expect(t!.captureCharFrame()).not.toContain("⇄ shuffle");
    await t!.mockMouse.moveTo(60, 20);
    h.clock.advance(200);
    const at = await find("⇄ shuffle");
    await t!.mockMouse.moveTo(...at);
    expect(s.zen.hover?.id).toBe("shuffle");
  });

  test("rows select on click and play on double-click; under the open drawer a click closes it", async () => {
    const s = await open();
    s.key("2");
    await rest(s);
    await click("Candle Math");
    expect(s.currentRow()).toMatchObject({ track: { title: "Candle Math" } });
    s.key("Left");
    await rest(s);
    await click("Candle Math");
    expect(place(s)).toBe("browse/browse");
    expect(s.zen.drawerOpen).toBe(false);
    await rest(s);
    await t!.mockMouse.doubleClick(...(await find("Velvet Hours").catch(() => find("Undertow"))));
    await s.idle();
    expect(calls("player.play")).toHaveLength(1);
  });
});

describe("frames", () => {
  const SIZES = [
    [120, 36],
    [80, 24],
    [64, 22],
  ] as const;

  test("stage, panels, view and lyrics at each size", async () => {
    const s = await zen();
    for (const [W, H] of SIZES) {
      s.resize(W, H);
      await rest(s);
      const shot = (name: string) => expect(frame(s)).toMatchSnapshot(`${W}x${H} ${name}`);
      shot("stage");
      s.key("Left");
      await rest(s);
      shot("drawer");
      s.key("Esc");
      s.key("Right");
      await rest(s);
      shot("up next");
      s.key("Esc");
      s.key("2");
      await rest(s);
      shot("view");
      s.key("Esc");
      s.key("l");
      s.key("i");
      await rest(s);
      shot("lyrics and details");
      s.key("Esc");
      s.key("Esc");
    }
  });

  test("a transition half way: characters and colours", async () => {
    const s = await zen();
    s.key("2");
    await s.idle();
    for (const at of [0, 84, 126, 126, 84]) {
      h.clock.advance(at);
      const rec = record(s);
      expect(rec.frame()).toMatchSnapshot("stage to view");
      // The gradient, top to bottom, at the left edge.
      expect([0, 9, 18, 27, 35].map((y) => rec.bg[y * s.W])).toMatchSnapshot("backgrounds");
    }
    expect(s.zen.busy()).toBe(false);
  });

  test("nothing playing, no lyrics, unsynced lyrics", async () => {
    const s = await zen();
    const words = (y0: number, y1: number) =>
      frame(s)
        .split("\n")
        .slice(y0, y1)
        .map((l) => l.trim())
        .filter(Boolean);
    const lyrics = s.d.lyrics!;
    s.d.lyrics = { ...lyrics, lines: null, plain: null };
    expect(words(25, 30)).toEqual([]);
    s.zen.toggleLyrics(true);
    expect(frame(s)).toContain("No lyrics for this track");
    s.zen.toggleLyrics(false);
    s.d.lyrics = { ...lyrics, lines: null, plain: "first\n\nsecond\nthird\nfourth" };
    expect(words(25, 30)).toEqual(["first", "second", "third"]);
    s.d.lyrics = { ...lyrics, lines: null, instrumental: true };
    expect(words(25, 30)).toEqual(["♪  instrumental  ♪"]);
    s.setPlayer({ ...s.d.player!, track: null, status: "stopped" });
    const f = frame(s);
    expect(f).toContain("Nothing playing");
    expect(f).toContain("← open the library to pick something");
  });

  test("before the first lyrics line the next one waits dim; blank lines stay blank", async () => {
    const s = await zen();
    const at = (ms: number) => {
      s.setPlayer({ ...s.d.player!, positionMs: ms, sampledAt: h.clock.t });
      record(s);
      h.clock.advance(400);
      return record(s)
        .frame()
        .split("\n")
        .slice(26, 29)
        .map((l) => l.trim());
    };
    const lines = s.d.lyrics!.lines!;
    expect(at(0)).toEqual(["", "", lines[0]!.text]);
    expect(at(lines[0]!.atMs)).toEqual(["", lines[0]!.text, lines[1]!.text]);
  });

  test("every state draws at every size, and controls never tell their state by colour alone", async () => {
    const s = await zen();
    for (const icons of ["nerd", "unicode", "ascii"] as const) {
      s.config.ui.icons = icons;
      s.glyphs = GLYPHS[icons];
      for (const [W, H] of [...SIZES, [200, 60], [70, 22], [40, 15], [30, 10]] as const) {
        s.resize(W, H);
        for (const keys of [[], ["Left"], ["Right"], ["2"], ["l"], ["i"], ["2", "Left"], ["7"]]) {
          for (const key of keys) s.key(key);
          await rest(s);
          expect(frame(s).split("\n")).toHaveLength(H);
          for (let i = 0; i < 6; i++) s.key("Esc");
        }
      }
    }
    s.resize(120, 36);
    s.theme = builtinTheme("mono");
    await rest(s);
    const liked = frame(s);
    s.patchLiked([2], () => ["spotify"]);
    expect(frame(s)).not.toBe(liked);
    const playing = frame(s);
    s.setPlayer({ ...s.d.player!, status: "paused" });
    expect(frame(s)).not.toBe(playing);
  });
});
