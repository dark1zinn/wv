import { afterEach, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import { listLayout } from "../../../src/tui/components/main.ts";
import type { FakeDaemonOptions } from "../../fakes/daemon.ts";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";

/** What the mouse does beyond rows and views (those are in frame.test.tsx): clicks go where the text is on screen. */

const W = 120;
const H = 36;
const BAR = H - 3;

let h: Harness;
let t: TestRendererSetup;
afterEach(() => {
  t.renderer.destroy();
  h.close();
});

async function start(
  seed?: FakeDaemonOptions["seed"],
  opts: { height?: number; keymap?: "vim" } = {},
) {
  const height = opts.height ?? H;
  h = await storeWithFake({ width: W, height, seed, keymap: opts.keymap });
  t = await renderFrame(h.store, W, height);
}

async function lines(): Promise<string[]> {
  await h.store.idle();
  await t.renderOnce();
  return t.captureCharFrame().split("\n");
}

/** Where `text` is on screen (row `y` when given). Every character of these screens is one cell wide. */
async function find(text: string, y?: number): Promise<[number, number]> {
  const all = await lines();
  const row = y ?? all.findIndex((l) => l.includes(text));
  const x = all[row]?.indexOf(text) ?? -1;
  if (x < 0) throw new Error(`"${text}" isn't on screen:\n${all.join("\n")}`);
  return [x, row];
}

async function click(text: string, y?: number) {
  await t.mockMouse.click(...(await find(text, y)));
  await h.store.idle();
}

const calls = (method: string) =>
  h.fake.calls.filter((c) => c.method === method).map((c) => c.params);

/** Let a burst of mouse steps go out. */
async function settle() {
  h.clock.advance(100);
  await h.store.idle();
}

test("the wheel over the volume changes it at once and sends a burst as one call", async () => {
  await start();
  const [x, y] = await find("70%", BAR);
  for (let i = 0; i < 3; i++) await t.mockMouse.scroll(x, y, "up");
  expect(h.store.d.player?.volume).toBe(85);
  expect(calls("player.volume")).toEqual([]);
  await settle();
  expect(calls("player.volume")).toEqual([{ value: 85 }]);

  await t.mockMouse.scroll(x, y, "down");
  await settle();
  expect(h.fake.state.volume).toBe(80);
  expect((await lines())[BAR]).toContain("80%");
  // The list under the pointer's row column stays where it was.
  expect(h.store.cursor().cur).toBe(0);
});

test("the wheel stops at 0 and 100, and turns back from there without a dead zone", async () => {
  await start((s) => void (s.volume = 95));
  const [x, y] = await find("vol", BAR);
  for (let i = 0; i < 4; i++) await t.mockMouse.scroll(x, y, "up");
  await t.mockMouse.scroll(x, y, "down");
  await settle();
  expect(h.fake.state.volume).toBe(95);
});

test("the volume bars are a slider; the label mutes; louder unmutes", async () => {
  await start();
  const [x, y] = await find("▮", BAR);
  await t.mockMouse.click(x + 2, y);
  await settle();
  expect(h.fake.state.volume).toBe(30);
  await t.mockMouse.drag(x + 2, y, x + 9, y);
  await settle();
  expect(h.fake.state.volume).toBe(100);
  await t.mockMouse.drag(x + 9, y, x - 3, y);
  await settle();
  expect(h.fake.state.volume).toBe(0);

  await click("vol", BAR);
  expect(h.fake.state.muted).toBe(true);
  await t.mockMouse.scroll(x, y, "down");
  await settle();
  expect(h.fake.state.muted).toBe(true);
  await t.mockMouse.scroll(x, y, "up");
  await settle();
  expect(h.fake.state).toMatchObject({ muted: false, volume: 5 });
});

test("the wheel over the progress bar seeks 5 s a notch, up is forward", async () => {
  await start();
  const y = BAR + 1;
  const [x] = await find("━", y);
  const from = h.store.position();
  for (let i = 0; i < 3; i++) await t.mockMouse.scroll(x, y, "up");
  await t.mockMouse.scroll(x, y, "down");
  await settle();
  expect(calls("player.seek")).toEqual([{ ms: from + 10_000 }]);
});

test("heart, shuffle, repeat and title in the now-playing bar are buttons", async () => {
  await start();
  const playing = h.store.d.player!.track!;
  await click("♡", BAR);
  expect(calls("library.like")).toEqual([{ trackIds: [playing.id], on: true }]);
  await click("♥", BAR);
  expect(calls("library.like").at(-1)).toEqual({ trackIds: [playing.id], on: false });
  await click("↻ all", BAR);
  expect(h.fake.state.repeat).toBe("one");
  await click(playing.title, BAR);
  expect(h.store.ui.view.id).toBe("queue");
});

test("shuffle in the bar shuffles in Sync review too, where the key skips an issue", async () => {
  await start();
  h.store.goView({ id: "sync", arg: "" });
  await click("⇄ off", BAR);
  expect(h.fake.state.shuffle).toBe(true);
  expect(calls("sync.resolve")).toEqual([]);
});

test("a click on a lyrics line plays from there, with the offset", async () => {
  await start((s) => {
    for (const x of s.lib.tracks) s.lyricOffsets.set(x.id, 500);
  });
  await lines();
  const l = h.store.d.lyrics!;
  const all = await lines();
  // Long lines are cut short on screen.
  const shown = (text: string) => `│   ${text.slice(0, 20)}`;
  const i = l.lines!.findIndex((x) => x.text && all.some((row) => row.includes(shown(x.text))));
  await click(shown(l.lines![i]!.text).slice(2));
  expect(calls("player.seek")).toEqual([{ ms: l.lines![i]!.atMs - 500 }]);

  h.store.goView({ id: "lyrics", arg: "" });
  const [, y] = await find("› ");
  await t.mockMouse.click(60, y + 1);
  await h.store.idle();
  expect(calls("player.seek")).toHaveLength(2);
});

test("a click dismisses a toast or does what it offers, and never reaches the row below", async () => {
  await start();
  h.store.toast("It broke", "error");
  const [x, y] = await find("It broke");
  await t.mockMouse.doubleClick(x, y);
  await h.store.idle();
  expect(h.store.toasts).toEqual([]);
  expect(calls("player.play")).toEqual([]);

  let used = 0;
  h.store.toast("Log in again", "warn", { action: () => used++ });
  await click("Log in again");
  expect(used).toBe(1);
  expect(h.store.toasts).toEqual([]);
});

test("the scrollbar jumps and drags through the list", async () => {
  await start(undefined, { height: 20 });
  const g = h.store.geo();
  const x = g.main.x + g.main.w - 1;
  const { list } = listLayout(h.store);
  const top = list.y;
  const last = h.store.rows().length - 1;
  await t.mockMouse.drag(x, top, x, top + list.h - 1);
  expect(h.store.cursor().cur).toBe(last);
  await t.mockMouse.click(x, top);
  expect(h.store.cursor()).toMatchObject({ cur: 0, top: 0 });
});

test("the arrows of a setting change it; a click on its name only selects it", async () => {
  await start();
  h.store.goView({ id: "settings", arg: "" });
  const [x, y] = await find("Reduce motion");
  await t.mockMouse.click(x, y);
  await h.store.idle();
  expect(calls("config.set")).toEqual([]);
  const row = (await lines())[y]!;
  await t.mockMouse.click(row.indexOf("›", x), y);
  await h.store.idle();
  expect(calls("config.set")).toEqual([{ key: "ui.reduce_motion", value: true }]);
  await t.mockMouse.click(row.indexOf("‹", x), y);
  await h.store.idle();
  expect(calls("config.set").at(-1)).toEqual({ key: "ui.reduce_motion", value: false });
});

test("the wheel scrolls help and moves through the palette; a click beside them closes them", async () => {
  await start();
  h.store.key("?");
  await lines();
  await t.mockMouse.scroll(60, 10, "down");
  expect(h.store.ui.overlay).toMatchObject({ kind: "help", scroll: 3 });
  await t.mockMouse.click(1, 10);
  expect(h.store.ui.overlay).toBeNull();

  h.store.key(":");
  await lines();
  await t.mockMouse.scroll(60, 8, "down");
  await t.mockMouse.scroll(60, 8, "down");
  await t.mockMouse.scroll(60, 8, "up");
  expect(h.store.ui.overlay).toMatchObject({ kind: "palette", sel: 1 });
  // Beside the box nothing scrolls, and nothing underneath does either.
  await t.mockMouse.scroll(4, 10, "down");
  expect(h.store.ui.overlay).toMatchObject({ kind: "palette", sel: 1 });
  expect(h.store.cursor().cur).toBe(0);
});

test("a confirmation can be answered with the mouse; a click beside it changes nothing", async () => {
  await start();
  h.store.goView({ id: "accounts", arg: "" });
  await lines();
  expect(h.store.currentRow()).toMatchObject({ id: "spotify-web" });
  h.store.key("Enter");
  const [x, y] = await find("Esc cancel");
  await t.mockMouse.click(1, 20);
  expect(h.store.ui.overlay?.kind).toBe("dialog");
  await t.mockMouse.click(x, y);
  expect(h.store.ui.overlay).toBeNull();
  expect(calls("providers.logout")).toEqual([]);
  h.store.key("Enter");
  await click("↵ log out");
  expect(calls("providers.logout")).toEqual([{ provider: "spotify-web" }]);
});

test("a which-key entry can be clicked", async () => {
  await start(undefined, { keymap: "vim" });
  h.store.key("g");
  h.clock.advance(1000);
  await lines();
  const wk = h.store.engineState.whichKey!;
  const queue = wk.items.find((it) => it.label.includes("Queue"))!;
  const all = await lines();
  const y = all.findLastIndex((l) => l.includes(queue.label));
  await t.mockMouse.click(all[y]!.lastIndexOf(queue.label), y);
  await h.store.idle();
  expect(h.store.ui.view.id).toBe("queue");
});

test("the service chips open Accounts; the wheel moves through the sidebar", async () => {
  await start();
  const at = h.store.ui.sideIdx;
  await t.mockMouse.scroll(5, 10, "down");
  expect(h.store.ui.focus).toBe("side");
  expect(h.store.ui.sideIdx).toBeGreaterThan(at);
  await click("YT Music", 0);
  expect(h.store.ui.view.id).toBe("accounts");
  const row = h.store.currentRow();
  expect(row?.type === "item" && row.id).toBe("ytmusic");
});
