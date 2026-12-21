import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { type FakeDaemon, type FakeState, startFakeDaemon } from "../../fakes/daemon.ts";
import {
  cursorRow,
  resetFake,
  selectedRows,
  startTui,
  type TuiSession,
  waitForCalls,
  waitForCursor,
} from "./harness.ts";

/** The vim keymap in a real terminal (DemoSpec §6 vim extras, §7): every key family, one fresh TUI per test. */

const seed = (s: FakeState) => {
  s.config.ui.icons = "unicode";
  s.config.ui.keymap = "vim";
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
  // The keymap comes from the daemon's config: the vim hint shows once it is active.
  await tui.waitForText("g… goto · \\ leader");
});

afterEach(async () => {
  await tui.close();
});

test("motion: j/k, counts, 0 is not a count, half and full pages, gg/G, Home/End", async () => {
  // Esc drops a count.
  tui.write("3");
  await tui.waitForText(/ NORMAL {2}3 /);
  tui.press("Esc");
  await tui.waitForGone(/ NORMAL {2}3 /);
  tui.write("5");
  await tui.waitForText(/ NORMAL {2}5 /);
  tui.write("j");
  await waitForCursor(tui, "Cathode Garden");
  tui.write("k");
  await waitForCursor(tui, "Orbit of Small Things");
  tui.write("0");
  await tui.waitForText("0 isn’t bound in the vim keymap — press ? for help");
  expect(cursorRow(tui)).toContain("Orbit of Small Things");
  // `0` continues a count: 10 rows down from row 5.
  tui.write("10j");
  await waitForCursor(tui, "Platform 9 Drift");
  tui.write("gg");
  await waitForCursor(tui, "Saltwater Lines");
  // Half a page is 14 rows at 36 lines (page = bodyH − 4 = 28).
  tui.press("C-d");
  await waitForCursor(tui, "Platform 9 Drift");
  tui.press("C-u");
  await waitForCursor(tui, "Saltwater Lines");
  tui.press("C-f");
  await waitForCursor(tui, "Dust & Daylight");
  tui.press("C-b");
  await waitForCursor(tui, "Saltwater Lines");
  tui.write("G");
  await waitForCursor(tui, "Dust & Daylight");
  tui.press("Home");
  await waitForCursor(tui, "Saltwater Lines");
  tui.press("End");
  await waitForCursor(tui, "Dust & Daylight");
  tui.press("Up");
  await waitForCursor(tui, "Wheat Field Tape");
}, 30_000);

test("playback: 3> skips three, counted seek and volume, mute, shuffle, repeat, like, Space", async () => {
  tui.write("3>");
  expect(await waitForCalls(fake, "player.next", 3)).toHaveLength(3);
  await tui.waitForText("▶ Low Tide Choir — Lumen Harbor · Tidal Memory");

  tui.write("]");
  tui.write("2[");
  expect(await waitForCalls(fake, "player.seek", 2)).toEqual([
    { deltaMs: 10_000 },
    { deltaMs: -20_000 },
  ]);

  tui.write("+");
  await tui.waitForText("vol ▮▮▮▮▮▮▮▮▯▯  75%");
  tui.write("3-");
  await tui.waitForText("vol ▮▮▮▮▮▮▯▯▯▯  60%");
  expect(await waitForCalls(fake, "player.volume", 2)).toEqual([{ delta: 5 }, { delta: -15 }]);

  tui.write("m");
  await tui.waitForText("vol ▯▯▯▯▯▯▯▯▯▯ muted");
  tui.write("m");
  await tui.waitForText("vol ▮▮▮▮▮▮▯▯▯▯  60%");
  expect(await waitForCalls(fake, "player.mute", 2)).toEqual([{ on: true }, { on: false }]);

  tui.write("s");
  await tui.waitForText("⇄ shuffle");
  tui.write("r");
  await tui.waitForText("↻ one");
  expect(await waitForCalls(fake, "player.shuffle")).toEqual([{ on: true }]);
  expect(await waitForCalls(fake, "player.repeat")).toEqual([{ mode: "one" }]);

  // L acts on the cursor row (main pane focused): Saltwater Lines is liked, so this unlikes it.
  tui.write("L");
  expect(await waitForCalls(fake, "library.like")).toEqual([{ trackIds: [1], on: false }]);
  await tui.waitForText("Removed like for “Saltwater Lines”");

  tui.write(" ");
  await waitForCalls(fake, "player.toggle");
  await tui.waitForText("‖ Low Tide Choir — Lumen Harbor");
}, 30_000);

test("views: g s/l/p/q/d/a/c/r, which-key, Esc and expiry clear the prefix, unbound keys hint", async () => {
  for (const [k, title] of [
    ["p", "Playlists"],
    ["q", "Queue"],
    ["d", "Downloads"],
    ["a", "Accounts"],
    ["c", "Settings"],
    ["r", "Sync review"],
    ["l", "Liked songs"],
  ] as const) {
    tui.write(`g${k}`);
    await tui.waitForText(`━ ${title} ━`);
  }
  tui.write("gs");
  await tui.waitForText(" INSERT ");
  await tui.waitForText("━ Search ━");
  tui.press("Esc");
  await tui.waitForText(" NORMAL ");

  // which-key shows the continuations 300 ms after the prefix and goes away with the next key.
  tui.write("g");
  await tui.waitForText(/ NORMAL {2}g… /);
  await tui.waitForText("g — goto");
  for (const entry of ["g      Top", "s      Search", "q      Queue", "r      Sync review"])
    expect(tui.snapshot()).toContain(entry);
  tui.write("q");
  await tui.waitForText("━ Queue ━");
  await tui.waitForGone("g — goto");

  // Esc drops a pending prefix: `s` is shuffle again.
  tui.write("g");
  await tui.waitForText(/ NORMAL {2}g… /);
  tui.press("Esc");
  await tui.waitForGone(/ NORMAL {2}g… /);
  tui.write("s");
  await tui.waitForText("Shuffle on");

  // The prefix expires after 2.5 s (a real timer in the TUI process, so the test waits for it).
  tui.write("g");
  await tui.waitForText("g — goto");
  await tui.waitForGone("g — goto", 5000);
  expect(tui.snapshot()).not.toMatch(/ NORMAL {2}g… /);
  tui.write("s");
  await tui.waitForText("Shuffle off");
  expect(tui.snapshot()).toContain("━ Queue ━");

  tui.write("z");
  await tui.waitForText("z isn’t bound in the vim keymap — press ? for help");
}, 30_000);

test("queue: dd, u, Ctrl-R, yy, p, P, J, K, x; a and A from Liked", async () => {
  tui.write("gq");
  await tui.waitForText("6 in queue · repeat all");
  tui.write("j");
  await waitForCursor(tui, "Undertow");
  tui.write("dd");
  expect(await waitForCalls(fake, "queue.remove")).toEqual([{ indices: [2] }]);
  await tui.waitForText("Removed 1 from queue (u to undo)");
  await tui.waitForText("Next up · 3");
  tui.write("u");
  await waitForCalls(fake, "queue.undo");
  await tui.waitForText("Next up · 4");
  tui.press("C-r");
  await waitForCalls(fake, "queue.redo");
  await tui.waitForText("Next up · 3");
  tui.write("u");
  await tui.waitForText("Next up · 4");
  await waitForCursor(tui, "Undertow");

  tui.write("yy");
  await tui.waitForText("Yanked “Undertow”");
  tui.write("p");
  await tui.waitForText("Next up · 5");
  tui.write("P");
  await tui.waitForText("Next up · 6");
  expect(await waitForCalls(fake, "queue.add", 2)).toEqual([
    { trackIds: [3], position: 3 },
    { trackIds: [3], position: 2 },
  ]);
  tui.write("J");
  await waitForCalls(fake, "queue.move");
  tui.write("K");
  expect(await waitForCalls(fake, "queue.move", 2)).toEqual([
    { from: 2, to: 3 },
    { from: 3, to: 2 },
  ]);
  tui.write("x");
  expect(await waitForCalls(fake, "queue.remove", 2)).toEqual([{ indices: [2] }, { indices: [2] }]);
  await tui.waitForText("Next up · 5");
  // VISUAL d removes the selected rows and returns to NORMAL.
  tui.write("Vj");
  await tui.waitForText(" VISUAL ");
  tui.write("d");
  expect((await waitForCalls(fake, "queue.remove", 3))[2]).toEqual({ indices: [2, 3] });
  await tui.waitForText("Next up · 3");
  await tui.waitForText(" NORMAL ");

  tui.write("gl");
  await tui.waitForText("━ Liked songs ━");
  tui.write("a");
  await tui.waitForText("Added to queue: Saltwater Lines");
  tui.write("j");
  await waitForCursor(tui, "Undertow");
  tui.write("A");
  await tui.waitForText("Playing next: Undertow");
  expect((await waitForCalls(fake, "queue.add", 4)).slice(2)).toEqual([
    { trackIds: [1], position: "end" },
    { trackIds: [3], position: "next" },
  ]);
}, 30_000);

test("V + j + a queues the selection and returns to NORMAL", async () => {
  tui.write("V");
  await tui.waitForText(" VISUAL ");
  await tui.waitForText("j/k extend · d remove · y yank · a queue · Esc exit");
  tui.write("jj");
  await waitForCursor(tui, "Low Tide Choir");
  expect(selectedRows(tui)).toBe(3);
  tui.write("a");
  await tui.waitForText("Added to queue: 3 tracks");
  await tui.waitForText(" NORMAL ");
  expect(await waitForCalls(fake, "queue.add")).toEqual([{ trackIds: [1, 3, 5], position: "end" }]);
  expect(selectedRows(tui)).toBe(1);
}, 30_000);

test("overlays: palette runs a command, help searches, the / filter, Esc cancels in order", async () => {
  tui.write(":");
  await tui.waitForText("━ Command ━");
  expect(tui.snapshot()).toContain(" COMMAND ");
  tui.write("queue");
  await tui.waitForText("Go to Queue");
  await tui.waitForText(/┃ : queue▏/);
  expect(tui.snapshot()).toMatch(/Go to Queue +g q ┃/);
  tui.press("Enter");
  await tui.waitForText("━ Queue ━");
  await tui.waitForText(" NORMAL ");
  tui.press("C-p");
  await tui.waitForText("━ Command ━");
  tui.press("Esc");
  await tui.waitForGone("━ Command ━");

  tui.write("?");
  await tui.waitForText("Help · keymap: vim");
  tui.write("/");
  tui.write("lyrics");
  await tui.waitForText(/\\ l {7}Lyrics/);
  await tui.waitForText(/ 1–\d of \d /);
  tui.press("Esc"); // leaves the search and clears it
  await tui.waitForText(/ 1–\d+ of \d{2} /);
  tui.press("Esc");
  await tui.waitForGone("Help · keymap");

  // The filter: Esc while typing clears it.
  tui.write("gl");
  await tui.waitForText("━ Liked songs ━");
  tui.write("/");
  await tui.waitForText(" INSERT ");
  tui.write("zzz");
  await tui.waitForText("No matches for “zzz”");
  tui.press("Esc");
  await tui.waitForText(" NORMAL ");
  await tui.waitForGone("No matches");

  // Esc order on one screen: an error toast, a kept filter, VISUAL.
  fake.state.failures.set("player.mute", "mute is broken");
  tui.write("m");
  await tui.waitForText("error · Esc to dismiss");
  tui.write("/");
  await tui.waitForText(" INSERT ");
  tui.write("shinjuku");
  await tui.waitForText("1 match");
  await waitForCursor(tui, "Shinjuku Rain Loop");
  expect(tui.snapshot()).not.toContain("Saltwater Lines");
  tui.press("Enter"); // keeps the filter
  await tui.waitForText(" NORMAL ");
  expect(tui.snapshot()).toContain("/ shinjuku");
  tui.write("V");
  await tui.waitForText(" VISUAL ");
  tui.press("Esc");
  await tui.waitForText(" NORMAL ");
  expect(tui.snapshot()).toContain("1 match");
  expect(tui.snapshot()).toContain("error · Esc to dismiss");
  tui.press("Esc");
  await tui.waitForGone("1 match");
  await waitForCursor(tui, "Saltwater Lines");
  expect(tui.snapshot()).toContain("error · Esc to dismiss");
  tui.press("Esc");
  await tui.waitForGone("error · Esc to dismiss");
}, 30_000);

test("two Esc presses in one burst back out of two layers", async () => {
  tui.write("/");
  await tui.waitForText(" INSERT ");
  tui.write("shinjuku");
  await tui.waitForText("1 match");
  tui.press("Enter"); // keeps the filter
  await tui.waitForText(" NORMAL ");
  tui.write("V");
  await tui.waitForText(" VISUAL ");
  // A terminal delivers a quick double Esc as ESC ESC in one read: VISUAL ends and the filter goes.
  tui.write("\x1b\x1b");
  await tui.waitForGone("1 match");
  expect(tui.snapshot()).toContain(" NORMAL ");
});

test("leader: \\ l lyrics, \\ f fix match, \\ d download", async () => {
  tui.write("\\");
  await tui.waitForText("\\ — leader");
  expect(tui.snapshot()).toMatch(/l {6}Lyrics/);
  tui.write("l");
  await tui.waitForText("━ Lyrics ━");
  await tui.waitForGone("\\ — leader");

  tui.write("gl");
  await tui.waitForText("━ Liked songs ━");
  tui.write("\\f");
  await tui.waitForText("Fix match · Saltwater Lines — Lumen Harbor (3:34)");
  tui.press("Esc");
  await tui.waitForGone("Fix match ·");

  tui.write("\\d");
  expect(await waitForCalls(fake, "downloads.enqueue")).toEqual([{ trackIds: [1] }]);
  await tui.waitForText(/Already downloaded or queued|Queued 1 download/);
}, 30_000);

test("q quits and the daemon keeps playing", async () => {
  tui.write("q");
  expect(await tui.exited).toBe(0);
  expect(tui.snapshot()).toContain("wv: TUI closed — wvd keeps playing in the background");
  expect(fake.calls.some((c) => c.method === "system.shutdown")).toBe(false);
}, 30_000);

test(":q in the palette quits", async () => {
  tui.write(":");
  await tui.waitForText("━ Command ━");
  tui.write("q");
  tui.press("Enter");
  expect(await tui.exited).toBe(0);
  expect(tui.snapshot()).toContain("wv: TUI closed — wvd keeps playing in the background");
}, 30_000);

test("Q stops the daemon", async () => {
  tui.write("Q");
  expect(await tui.exited).toBe(0);
  expect(await waitForCalls(fake, "system.shutdown")).toHaveLength(1);
  expect(tui.snapshot()).toContain("wv: TUI closed — daemon stopped");
}, 30_000);

test("resize 120×36 → 80×24 → 64×22: compact sidebar, then single pane with tabs; j/k and g still work", async () => {
  tui.resize(80, 24);
  await tui.waitForText("╭───╮┏━ Liked songs");
  expect(tui.snapshot()).not.toContain("Liked songs     29");
  // Sidebar 5 wide: the cursor column is 6.
  tui.write("j");
  await waitForCursor(tui, "Undertow", 6);

  tui.resize(64, 22);
  await tui.waitForText("[♥ Liked]");
  tui.write("j");
  await waitForCursor(tui, "Low Tide Choir", 1);
  tui.write("gq");
  await tui.waitForText("[≡ Queue]");
  tui.write("G");
  await waitForCursor(tui, "Last Train Glow", 1);
  tui.write("gg");
  await waitForCursor(tui, "Harbor Lights at 4AM", 1);
}, 30_000);
