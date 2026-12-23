import { afterEach, beforeEach, expect, test } from "bun:test";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { startTui, type TuiSession, until } from "./harness.ts";

/** Zen in a real PTY that plays a kitty terminal: the layout switch, a view and back, and what kitty gets sent. */

let fake: FakeDaemon;
let tui: TuiSession;

beforeEach(async () => {
  fake = await startFakeDaemon({
    seed: (s) => {
      s.config.ui.icons = "unicode";
      s.config.ui.mode = "zen";
    },
  });
  tui = await startTui({
    socket: fake.socket,
    cols: 120,
    rows: 36,
    kitty: true,
    cell: { width: 8, height: 16 },
    env: { TERM_PROGRAM: "kitty", COLORTERM: "truecolor" },
  });
  await tui.waitForText("Lumen Harbor · Tidal Memory", 10_000);
});

afterEach(async () => {
  await tui.close();
  fake.close();
});

/** Cells the cover takes, and the row and column it starts at. */
function cover() {
  const cells: [number, number][] = [];
  for (let y = 0; y < tui.screen.rows; y++)
    for (let x = 0; x < tui.screen.cols; x++)
      if (tui.screen.at(x, y).startsWith("\u{10eeee}")) cells.push([x, y]);
  return { n: cells.length, at: cells[0] };
}
const coverAt = (n: number, x: number, y: number) =>
  until(
    () => cover().n === n && cover().at?.join() === `${x},${y}`,
    () => `${n} cover cells from ${x},${y}, saw ${JSON.stringify(cover())}\n${tui.snapshot()}`,
    10_000,
  );

test("the cover flies to the dock and back without being sent again; quitting deletes it", async () => {
  await coverAt(36 * 18, 42, 4);
  tui.press("Left");
  await tui.waitForText("wv library");
  tui.press("Down", "Enter");
  await tui.waitForText("29 tracks · merged from Spotify + YT Music");
  await coverAt(6 * 3, 2, 33);
  tui.press("Down", "Enter");
  await tui.waitForText("Playing from Library › Liked songs");
  tui.press("Right");
  await coverAt(36 * 18, 42, 4);

  const kinds = tui.screen.graphics.filter((g) => g.keys.a !== undefined).map((g) => g.keys);
  const sent = kinds.filter((k) => k.a === "T");
  expect(sent).toHaveLength(1);
  const placed = kinds.filter((k) => k.a === "p");
  expect(placed.length).toBeGreaterThan(4);
  expect(placed.every((k) => k.i === sent[0]!.i && k.p === "1" && k.U === "1")).toBe(true);
  expect(placed.at(-1)).toMatchObject({ c: "36", r: "18" });

  tui.write("q");
  expect(await tui.exited).toBe(0);
  expect(tui.output()).toContain(`\x1b_Ga=d,d=I,i=${sent[0]!.i},q=2\x1b\\`);
}, 30_000);

test("Z and wv ui switch the layout", async () => {
  tui.write("Z");
  await tui.waitForText("Classic layout · Z switches back");
  await tui.waitForText("┏━ Liked songs");
  fake.emit("ui.mode", { mode: "zen" });
  await tui.waitForText("› library");
  await coverAt(36 * 18, 42, 4);
}, 30_000);

test("moving the mouse lights a control, as a terminal reports it", async () => {
  await tui.waitForText("⇄ shuffle");
  const lines = tui.snapshot().split("\n");
  const y = lines.findIndex((l) => l.includes("⇄ shuffle"));
  const x = lines[y]!.indexOf("⇄ shuffle");
  // SGR mouse: 35 is a move without a button, 0 the left button; cells count from 1.
  // The first frame's text arrives a moment before OpenTUI can tell what is under the mouse, so click once it is lit.
  tui.write(`\x1b[<35;${x + 2};${y + 1}M`);
  await until(
    () => tui.output().includes("\x1b[4m⇄ shuffle"),
    () => `the lit control\n${tui.snapshot()}`,
  );
  tui.write(`\x1b[<0;${x + 2};${y + 1}M\x1b[<0;${x + 2};${y + 1}m`);
  await tui.waitForText("Shuffle on");
  expect(fake.state.shuffle).toBe(true);
}, 30_000);
