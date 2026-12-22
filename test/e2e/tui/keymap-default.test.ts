import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { type FakeDaemon, type FakeState, startFakeDaemon } from "../../fakes/daemon.ts";
import {
  resetFake,
  selectedRows,
  startTui,
  type TuiSession,
  until,
  waitForCalls,
  waitForCursor,
} from "./harness.ts";

/** The default keymap in a real terminal (DemoSpec §6 default extras, §7): every key family, one fresh TUI per test. */

const seed = (s: FakeState) => {
  s.config.ui.icons = "unicode";
  s.config.ui.keymap = "default";
};

let fake: FakeDaemon;
let tui: TuiSession;

beforeAll(async () => {
  fake = await startFakeDaemon({ seed });
});
afterAll(() => fake.close());

beforeEach(async () => {
  resetFake(fake, seed);
  tui = await startTui({ socket: fake.socket, cols: 120, rows: 36 });
  await tui.waitForText("29 tracks · merged from Spotify + YT Music", 10_000);
  await tui.waitForText(": commands · 1-9 views · ? help");
});

afterEach(async () => {
  await tui.close();
});

test("motion: Down/Up, PgDn/PgUp, Home/End", async () => {
  tui.press("Down", "Down");
  await waitForCursor(tui, "Low Tide Choir");
  tui.press("Up");
  await waitForCursor(tui, "Undertow");
  // A page is bodyH − 4 = 28 rows at 36 lines.
  tui.press("PgDn");
  await waitForCursor(tui, "Dust & Daylight");
  tui.press("PgUp");
  await waitForCursor(tui, "Saltwater Lines");
  tui.press("End");
  await waitForCursor(tui, "Dust & Daylight");
  tui.press("Home");
  await waitForCursor(tui, "Saltwater Lines");
}, 30_000);

test("playback: Space, > and < (no counts), ] [, + = -, m, s, r, L", async () => {
  tui.press("Space");
  await waitForCalls(fake, "player.toggle");
  await tui.waitForText("▶ Harbor Lights at 4AM — Lumen Harbor");

  // No counts in the default keymap: `3` opens Playlists, `>` skips once.
  tui.write("3");
  await tui.waitForText("━ Playlists ━");
  tui.write(">");
  await tui.waitForText("▶ Undertow — Lumen Harbor");
  tui.write("<");
  expect(await waitForCalls(fake, "player.prev")).toHaveLength(1);
  expect(fake.calls.filter((c) => c.method === "player.next")).toHaveLength(1);

  tui.write("]");
  tui.write("[");
  expect(await waitForCalls(fake, "player.seek", 2)).toEqual([
    { deltaMs: 10_000 },
    { deltaMs: -10_000 },
  ]);

  tui.write("+");
  await tui.waitForText("vol ▮▮▮▮▮▮▮▮▯▯  75%");
  tui.write("=");
  await tui.waitForText("vol ▮▮▮▮▮▮▮▮▯▯  80%");
  tui.write("-");
  await tui.waitForText("vol ▮▮▮▮▮▮▮▮▯▯  75%");
  expect(await waitForCalls(fake, "player.volume", 3)).toEqual([
    { delta: 5 },
    { delta: 5 },
    { delta: -5 },
  ]);

  tui.write("m");
  await tui.waitForText("vol ▯▯▯▯▯▯▯▯▯▯ muted");
  await tui.waitForText("Muted");
  tui.write("s");
  await tui.waitForText("⇄ shuffle");
  tui.write("r");
  await tui.waitForText("↻ one");
  tui.write("r");
  await tui.waitForText("↻ off");
  expect(await waitForCalls(fake, "player.repeat", 2)).toEqual([{ mode: "one" }, { mode: "off" }]);

  // L from Liked songs: the cursor row.
  tui.write("2");
  await tui.waitForText("━ Liked songs ━");
  tui.write("L");
  expect(await waitForCalls(fake, "library.like")).toEqual([{ trackIds: [1], on: false }]);
  await tui.waitForText("Removed like for “Saltwater Lines”");
}, 30_000);

test("views: 1–8; no prefixes, so g and d only hint", async () => {
  for (const [k, title] of [
    ["3", "Playlists"],
    ["4", "Queue"],
    ["5", "Downloads"],
    ["6", "Accounts"],
    ["7", "Settings"],
    ["8", "Sync review"],
    ["2", "Liked songs"],
  ] as const) {
    tui.write(k);
    await tui.waitForText(`━ ${title} ━`);
  }
  tui.write("1");
  await tui.waitForText("━ Search ━");
  await tui.waitForText(" INSERT ");
  tui.press("Esc");
  await tui.waitForText(" NORMAL ");

  tui.write("g");
  await tui.waitForText("g isn’t bound in the default keymap — press ? for help");
  tui.write("d");
  await tui.waitForText("d isn’t bound in the default keymap — press ? for help");
  expect(tui.snapshot()).not.toContain("— goto");
}, 30_000);

test("queue: Del, Ctrl-Z, Ctrl-Y, Ctrl-C, Ctrl-V, Alt-↓/↑; a and A from Liked", async () => {
  tui.write("4");
  await tui.waitForText("6 in queue · repeat all");
  tui.press("Down");
  await waitForCursor(tui, "Undertow");
  tui.press("Del");
  expect(await waitForCalls(fake, "queue.remove")).toEqual([{ indices: [2] }]);
  await tui.waitForText("Removed 1 from queue (Ctrl-Z to undo)");
  await tui.waitForText("Next up · 3");
  tui.press("C-z");
  await waitForCalls(fake, "queue.undo");
  await tui.waitForText("Next up · 4");
  tui.press("C-y");
  await waitForCalls(fake, "queue.redo");
  await tui.waitForText("Next up · 3");
  tui.press("C-z");
  await tui.waitForText("Next up · 4");
  await waitForCursor(tui, "Undertow");

  tui.press("S-Down");
  await waitForCursor(tui, "Paper Boats");
  tui.press("C-c");
  await tui.waitForText("Yanked 2 tracks");
  tui.press("C-v");
  await tui.waitForText("Next up · 6");
  expect(await waitForCalls(fake, "queue.add")).toEqual([{ trackIds: [3, 4], position: 4 }]);
  tui.press("A-Down");
  await waitForCalls(fake, "queue.move");
  tui.press("A-Up");
  expect(await waitForCalls(fake, "queue.move", 2)).toEqual([
    { from: 3, to: 4 },
    { from: 4, to: 3 },
  ]);

  tui.write("2");
  await tui.waitForText("━ Liked songs ━");
  tui.write("a");
  await tui.waitForText("Added to queue: Saltwater Lines");
  tui.press("Down");
  await waitForCursor(tui, "Undertow");
  tui.write("A");
  await tui.waitForText("Playing next: Undertow");
  expect((await waitForCalls(fake, "queue.add", 3)).slice(1)).toEqual([
    { trackIds: [1], position: "end" },
    { trackIds: [3], position: "next" },
  ]);
}, 30_000);

test("Shift-↓ extends the selection; a queues it", async () => {
  tui.press("S-Down", "S-Down");
  await waitForCursor(tui, "Low Tide Choir");
  expect(selectedRows(tui)).toBe(3);
  expect(tui.snapshot()).toContain(" NORMAL ");
  tui.write("a");
  await tui.waitForText("Added to queue: 3 tracks");
  expect(await waitForCalls(fake, "queue.add")).toEqual([{ trackIds: [1, 3, 5], position: "end" }]);
  expect(selectedRows(tui)).toBe(1);
}, 30_000);

test("overlays: palette, help search, the / filter, Esc cancels selection → filter → errors", async () => {
  tui.write(":");
  await tui.waitForText("━ Command palette ━");
  expect(tui.snapshot()).toContain(" COMMAND ");
  tui.write("queue");
  await tui.waitForText("Go to Queue");
  await tui.waitForText(/┃ > queue▏/);
  expect(tui.snapshot()).toMatch(/Go to Queue +4 ┃/);
  tui.press("Enter");
  await tui.waitForText("━ Queue ━");
  tui.press("C-p");
  await tui.waitForText("━ Command palette ━");
  tui.press("Esc");
  await tui.waitForGone("━ Command palette ━");

  tui.write("?");
  await tui.waitForText("Help · keymap: default");
  tui.write("/");
  tui.write("redo");
  await tui.waitForText(" 1–1 of 1 ");
  expect(tui.snapshot()).toMatch(/Ctrl-Y {4}Redo/);
  tui.press("Esc"); // leaves the search and clears it
  await tui.waitForText(/ 1–\d+ of \d{2} /);
  tui.press("Esc");
  await tui.waitForGone("Help · keymap");

  tui.write("2");
  await tui.waitForText("━ Liked songs ━");
  fake.state.failures.set("player.shuffle", "shuffle is broken");
  tui.write("s");
  await tui.waitForText("error · Esc to dismiss");
  tui.write("/");
  await tui.waitForText(" INSERT ");
  tui.write("neon");
  await tui.waitForText(/\d+ matches/);
  tui.press("Enter");
  await tui.waitForText(" NORMAL ");
  tui.press("S-Down");
  await until(
    () => selectedRows(tui) === 2,
    () => `2 selected rows\n${tui.snapshot()}`,
  );
  tui.press("Esc");
  await until(
    () => selectedRows(tui) === 1,
    () => `1 selected rows\n${tui.snapshot()}`,
  );
  expect(tui.snapshot()).toMatch(/\d+ matches/);
  tui.press("Esc");
  await tui.waitForGone(/\d+ matches/);
  expect(tui.snapshot()).toContain("error · Esc to dismiss");
  tui.press("Esc");
  await tui.waitForGone("error · Esc to dismiss");
}, 30_000);

test("l lyrics, f fix match, D download", async () => {
  tui.write("l");
  await tui.waitForText("━ Lyrics ━");
  tui.write("2");
  await tui.waitForText("━ Liked songs ━");
  tui.write("f");
  await tui.waitForText("Fix match · Saltwater Lines — Lumen Harbor (3:34)");
  tui.press("Esc");
  await tui.waitForGone("Fix match ·");
  tui.write("D");
  expect(await waitForCalls(fake, "downloads.enqueue")).toEqual([{ trackIds: [1] }]);
  await tui.waitForText(/Already downloaded or queued|Queued 1 download/);
}, 30_000);

test("q in the palette quits", async () => {
  tui.write(":");
  await tui.waitForText("━ Command palette ━");
  tui.write("q");
  tui.press("Enter");
  expect(await tui.exited).toBe(0);
  expect(tui.snapshot()).toContain("wv: TUI closed — wvd keeps playing in the background");
  expect(fake.calls.some((c) => c.method === "system.shutdown")).toBe(false);
}, 30_000);

test("resize 120×36 → 80×24 → 64×22: arrows and number keys still work", async () => {
  tui.resize(80, 24);
  await tui.waitForText("╭───╮┏━ Liked songs");
  tui.press("Down");
  await waitForCursor(tui, "Undertow", 6);

  tui.resize(64, 22);
  await tui.waitForText("[♥ Liked]");
  tui.press("Down");
  await waitForCursor(tui, "Low Tide Choir", 1);
  tui.write("4");
  await tui.waitForText("[≡ Queue]");
  tui.press("End");
  await waitForCursor(tui, "Last Train Glow", 1);
  tui.press("Home");
  await waitForCursor(tui, "Harbor Lights at 4AM", 1);
}, 30_000);
