import { afterEach, beforeEach, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { startTui, type TuiSession, until } from "./harness.ts";

/**
 * Album art over kitty graphics in a real PTY: the harness plays a kitty terminal (answers the graphics probe and the
 * cell-size query), so the TUI uploads the playing track's art and draws placeholder cells for it.
 */

let fake: FakeDaemon;
let tui: TuiSession;

beforeEach(async () => {
  fake = await startFakeDaemon({
    seed: (s) => void (s.config.ui.icons = "unicode"),
  });
  tui = await startTui({
    socket: fake.socket,
    cols: 120,
    rows: 36,
    kitty: true,
    cell: { width: 8, height: 16 },
    env: { TERM_PROGRAM: "kitty", COLORTERM: "truecolor" },
  });
  await tui.waitForText("29 tracks · merged from Spotify + YT Music", 10_000);
});

afterEach(async () => {
  await tui.close();
  fake.close();
});

/** Placeholder cells on screen, with the foreground each was drawn in. */
function placeholders() {
  const cells: { x: number; y: number; fg: string | null }[] = [];
  for (let y = 0; y < tui.screen.rows; y++)
    for (let x = 0; x < tui.screen.cols; x++)
      if (tui.screen.at(x, y).startsWith("\u{10eeee}"))
        cells.push({ x, y, fg: tui.screen.placeholderFg(x, y) });
  return cells;
}

/** Transmissions (`a=T`) received so far, each with its full payload. */
function uploads() {
  const out: { keys: Record<string, string>; payload: string }[] = [];
  for (const g of tui.screen.graphics) {
    if (g.keys.a === "T") out.push({ keys: g.keys, payload: g.payload });
    else if (g.keys.m !== undefined && !g.keys.a && out.length) out.at(-1)!.payload += g.payload;
  }
  return out;
}

// The art slot at 120×36: 32×16 cells from (86, 2); the fake's art is square, so it fills the slot.
const SLOT = { x: 86, y: 2, w: 32, h: 16 };

test("the art is uploaded and shown as placeholders; the palette covers them; quitting deletes it", async () => {
  await until(
    () => placeholders().length === SLOT.w * SLOT.h,
    () => `${SLOT.w * SLOT.h} placeholder cells, saw ${placeholders().length}\n${tui.snapshot()}`,
    10_000,
  );
  const [up] = uploads();
  expect(up!.keys).toMatchObject({
    a: "T",
    U: "1",
    f: "32",
    o: "z",
    t: "d",
    q: "2",
    c: "32",
    r: "16",
  });
  const id = Number(up!.keys.i);
  expect(id).toBeGreaterThan(0);
  expect(id).toBeLessThanOrEqual(0xffffff);
  const pixels = inflateSync(Buffer.from(up!.payload, "base64"));
  expect(pixels.length).toBe(Number(up!.keys.s) * Number(up!.keys.v) * 4);
  const cells = placeholders();
  expect(cells[0]).toMatchObject({ x: SLOT.x, y: SLOT.y });
  const fg = `#${id.toString(16).padStart(6, "0")}`;
  expect(cells.every((c) => c.fg === fg)).toBe(true);

  // The palette (x 24..95, y 3..) overlaps the slot's left columns: it covers those placeholders.
  tui.write(":");
  await tui.waitForText("Command palette");
  await until(
    () => placeholders().length < SLOT.w * SLOT.h,
    () => `the palette over the art\n${tui.snapshot()}`,
  );
  expect(placeholders().some((c) => c.x < 96 && c.y >= 3 && c.y < 15)).toBe(false);
  tui.press("Esc");
  await tui.waitForGone("Command palette");
  await until(
    () => placeholders().length === SLOT.w * SLOT.h,
    () => `the art back after the palette\n${tui.snapshot()}`,
  );
  expect(uploads()).toHaveLength(1);

  tui.write("q");
  await tui.exited;
  const raw = tui.output();
  const del = raw.lastIndexOf(`\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`);
  expect(del).toBeGreaterThan(-1);
  expect(del).toBeLessThan(raw.lastIndexOf("\x1b[?1049l"));
}, 30_000);

test("Ctrl-L sends the art again with the same id", async () => {
  await until(
    () => placeholders().length === SLOT.w * SLOT.h,
    () => `placeholders\n${tui.snapshot()}`,
    10_000,
  );
  const id = uploads()[0]!.keys.i;
  tui.press("C-l");
  // Its chunks arrive over several writes: wait for the last one.
  await until(
    () => uploads()[1]?.payload.length === uploads()[0]!.payload.length,
    () => `a second whole upload, saw ${uploads().map((u) => u.payload.length)}`,
  );
  expect(uploads()[1]!.keys.i).toBe(id);
  expect(uploads()[1]!.payload).toBe(uploads()[0]!.payload);
  await until(
    () => placeholders().length === SLOT.w * SLOT.h,
    () => `placeholders after the redraw\n${tui.snapshot()}`,
  );
}, 30_000);
