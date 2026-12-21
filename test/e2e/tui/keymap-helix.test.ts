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

/** The helix keymap in a real terminal (DemoSpec §6 helix extras, §7): every key family, one fresh TUI per test. */

const seed = (s: FakeState) => {
  s.config.ui.icons = "unicode";
  s.config.ui.keymap = "helix";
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
  // The keymap comes from the daemon's config: the helix hint shows once it is active.
  await tui.waitForText("␣ space menu · ↵ play · x select");
});

afterEach(async () => {
  await tui.close();
});

const selected = (n: number) =>
  until(
    () => selectedRows(tui) === n,
    () => `${n} selected rows, saw ${selectedRows(tui)}\n${tui.snapshot()}`,
  );

test("motion: j/k, half pages, gg/ge, PgDn, Home/End; digits are not counts", async () => {
  tui.write("jj");
  await waitForCursor(tui, "Low Tide Choir");
  tui.write("k");
  await waitForCursor(tui, "Undertow");
  tui.write("5");
  await tui.waitForText("5 isn’t bound in the helix keymap — press ? for help");
  tui.write("j");
  await waitForCursor(tui, "Low Tide Choir");
  // Half a page is 14 rows at 36 lines.
  tui.press("C-d");
  await waitForCursor(tui, "Fjord Signal");
  tui.press("C-u");
  await waitForCursor(tui, "Low Tide Choir");
  tui.write("ge");
  await waitForCursor(tui, "Dust & Daylight");
  tui.write("gg");
  await waitForCursor(tui, "Saltwater Lines");
  tui.press("PgDn");
  await waitForCursor(tui, "Dust & Daylight");
  tui.press("Home");
  await waitForCursor(tui, "Saltwater Lines");
  tui.press("End");
  await waitForCursor(tui, "Dust & Daylight");
}, 30_000);

test("playback: Space p, > <, ] [, + -, m, s, r, L", async () => {
  tui.write(" ");
  await tui.waitForText("Space — space menu");
  for (const entry of ["p      Play / pause", "l      Lyrics", "f      Fix match"])
    expect(tui.snapshot()).toContain(entry);
  tui.write("p");
  await waitForCalls(fake, "player.toggle");
  await tui.waitForText("▶ Harbor Lights at 4AM — Lumen Harbor");
  await tui.waitForGone("Space — space menu");

  tui.write(">");
  await tui.waitForText("▶ Undertow — Lumen Harbor");
  tui.write("<");
  await waitForCalls(fake, "player.prev");
  tui.write("]");
  tui.write("[");
  expect(await waitForCalls(fake, "player.seek", 2)).toEqual([
    { deltaMs: 10_000 },
    { deltaMs: -10_000 },
  ]);
  tui.write("+");
  await tui.waitForText("vol ▮▮▮▮▮▮▮▮▯▯  75%");
  tui.write("-");
  await tui.waitForText("vol ▮▮▮▮▮▮▮▯▯▯  70%");
  tui.write("m");
  await tui.waitForText("vol ▯▯▯▯▯▯▯▯▯▯ muted");
  tui.write("s");
  await tui.waitForText("⇄ shuffle");
  tui.write("r");
  await tui.waitForText("↻ one");
  expect(await waitForCalls(fake, "player.volume", 2)).toEqual([{ delta: 5 }, { delta: -5 }]);
  expect(await waitForCalls(fake, "player.mute")).toEqual([{ on: true }]);
  expect(await waitForCalls(fake, "player.shuffle")).toEqual([{ on: true }]);
  expect(await waitForCalls(fake, "player.repeat")).toEqual([{ mode: "one" }]);

  tui.write("L");
  expect(await waitForCalls(fake, "library.like")).toEqual([{ trackIds: [1], on: false }]);
  await tui.waitForText("Removed like for “Saltwater Lines”");
}, 30_000);

test("views: g s/l/p/q/d/a/c/r and Space s; which-key; unbound keys hint", async () => {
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
  tui.write("gl");
  await tui.waitForText("━ Liked songs ━");
  tui.write(" s");
  await tui.waitForText("━ Search ━");
  await tui.waitForText(" INSERT ");
  tui.press("Esc");
  await tui.waitForText(" NORMAL ");

  tui.write("g");
  await tui.waitForText("g — goto");
  for (const entry of ["g      Top", "e      Bottom", "q      Queue"])
    expect(tui.snapshot()).toContain(entry);
  tui.write("q");
  await tui.waitForText("━ Queue ━");
  await tui.waitForGone("g — goto");

  tui.write("gz");
  await tui.waitForText("g z isn’t bound in the helix keymap — press ? for help");
}, 30_000);

test("queue: d, u, U, y, p, P, J, K; a and A from Liked", async () => {
  tui.write("gq");
  await tui.waitForText("6 in queue · repeat all");
  tui.write("j");
  await waitForCursor(tui, "Undertow");
  tui.write("d");
  expect(await waitForCalls(fake, "queue.remove")).toEqual([{ indices: [2] }]);
  await tui.waitForText("Removed 1 from queue (u to undo)");
  await tui.waitForText("Next up · 3");
  tui.write("u");
  await waitForCalls(fake, "queue.undo");
  await tui.waitForText("Next up · 4");
  tui.write("U");
  await waitForCalls(fake, "queue.redo");
  await tui.waitForText("Next up · 3");
  tui.write("u");
  await tui.waitForText("Next up · 4");
  await waitForCursor(tui, "Undertow");

  tui.write("y");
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

test("selection: x extends by line, % selects all, ; collapses, v + j + a queues and returns to NORMAL", async () => {
  tui.write("x");
  await selected(1);
  tui.write("x");
  await waitForCursor(tui, "Undertow");
  await selected(2);
  expect(tui.snapshot()).toContain(" NORMAL ");
  tui.write(";");
  await selected(1);
  tui.write("%");
  await waitForCursor(tui, "Dust & Daylight");
  // Every visible track row is selected.
  await selected(29);
  tui.write(";");
  await selected(1);

  tui.write("gg");
  await waitForCursor(tui, "Saltwater Lines");
  tui.write("v");
  await tui.waitForText(" SELECT ");
  tui.write("j");
  await selected(2);
  tui.write("a");
  await tui.waitForText("Added to queue: 2 tracks");
  await tui.waitForText(" NORMAL ");
  expect(await waitForCalls(fake, "queue.add")).toEqual([{ trackIds: [1, 3], position: "end" }]);
  await selected(1);
}, 30_000);

test("overlays: palette, help search, the / filter, Esc cancels mode → selection → filter → errors", async () => {
  tui.write(":");
  await tui.waitForText("━ Command ━");
  tui.write("queue");
  await tui.waitForText("Go to Queue");
  await tui.waitForText(/┃ : queue▏/);
  expect(tui.snapshot()).toMatch(/Go to Queue +g q ┃/);
  tui.press("Enter");
  await tui.waitForText("━ Queue ━");

  tui.write("?");
  await tui.waitForText("Help · keymap: helix");
  tui.write("/");
  tui.write("select all");
  await tui.waitForText(" 1–1 of 1 ");
  expect(tui.snapshot()).toMatch(/% {9}Select all/);
  tui.press("Esc");
  await tui.waitForText(/ 1–\d+ of \d{2} /);
  tui.press("Esc");
  await tui.waitForGone("Help · keymap");

  tui.write("gl");
  await tui.waitForText("━ Liked songs ━");
  fake.state.failures.set("player.repeat", "repeat is broken");
  tui.write("r");
  await tui.waitForText("error · Esc to dismiss");
  tui.write("/");
  await tui.waitForText(" INSERT ");
  tui.write("neon");
  await tui.waitForText(/\d+ matches/);
  tui.press("Enter");
  await tui.waitForText(" NORMAL ");
  tui.write("v");
  await tui.waitForText(" SELECT ");
  tui.write("j");
  await selected(2);
  tui.press("Esc"); // mode (and its selection)
  await tui.waitForText(" NORMAL ");
  await selected(1);
  tui.write("xx");
  await selected(2);
  tui.press("Esc"); // selection
  await selected(1);
  expect(tui.snapshot()).toMatch(/\d+ matches/);
  tui.press("Esc"); // filter
  await tui.waitForGone(/\d+ matches/);
  expect(tui.snapshot()).toContain("error · Esc to dismiss");
  tui.press("Esc"); // error toasts
  await tui.waitForGone("error · Esc to dismiss");
}, 30_000);

test("space menu: Space l lyrics, Space f fix match, Space d download", async () => {
  tui.write(" l");
  await tui.waitForText("━ Lyrics ━");
  tui.write("gl");
  await tui.waitForText("━ Liked songs ━");
  tui.write(" f");
  await tui.waitForText("Fix match · Saltwater Lines — Lumen Harbor (3:34)");
  tui.press("Esc");
  await tui.waitForGone("Fix match ·");
  tui.write(" d");
  expect(await waitForCalls(fake, "downloads.enqueue")).toEqual([{ trackIds: [1] }]);
  await tui.waitForText(/Already downloaded or queued|Queued 1 download/);
}, 30_000);

test("q quits and the daemon keeps playing", async () => {
  tui.write("q");
  expect(await tui.exited).toBe(0);
  expect(tui.snapshot()).toContain("wv: TUI closed — wvd keeps playing in the background");
  expect(fake.calls.some((c) => c.method === "system.shutdown")).toBe(false);
}, 30_000);

test("Q stops the daemon", async () => {
  tui.write("Q");
  expect(await tui.exited).toBe(0);
  expect(await waitForCalls(fake, "system.shutdown")).toHaveLength(1);
  expect(tui.snapshot()).toContain("wv: TUI closed — daemon stopped");
}, 30_000);

test("resize 120×36 → 80×24 → 64×22: j/k and g still work", async () => {
  tui.resize(80, 24);
  await tui.waitForText("╭───╮┏━ Liked songs");
  tui.write("j");
  await waitForCursor(tui, "Undertow", 6);

  tui.resize(64, 22);
  await tui.waitForText("[♥ Liked]");
  tui.write("j");
  await waitForCursor(tui, "Low Tide Choir", 1);
  tui.write("gq");
  await tui.waitForText("[≡ Queue]");
  tui.write("ge");
  await waitForCursor(tui, "Last Train Glow", 1);
  tui.write("gg");
  await waitForCursor(tui, "Harbor Lights at 4AM", 1);
}, 30_000);
