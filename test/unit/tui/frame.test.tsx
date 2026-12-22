import { afterEach, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";

/** The frame against the fake library at the DemoSpec §1 breakpoints, and mouse handling. */

let h: Harness | undefined;
let t: TestRendererSetup | undefined;
afterEach(() => {
  t?.renderer.destroy();
  t = undefined;
  h?.close();
  h = undefined;
});

const trimmed = (frame: string) =>
  frame
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trimEnd();

for (const [W, H] of [
  [120, 36],
  [100, 30],
  [80, 24],
  [64, 22],
] as const) {
  test(`frame at ${W}×${H}`, async () => {
    h = await storeWithFake({ width: W, height: H });
    t = await renderFrame(h.store, W, H);
    const frame = trimmed(t.captureCharFrame());
    expect(frame).toMatchSnapshot();
    const lines = frame.split("\n");
    expect(lines).toHaveLength(H);
    // The mode line is always the last row; the now-playing bar sits above it.
    expect(lines[H - 1]).toStartWith(" NORMAL ");
    expect(lines[H - 1]).toEndWith("mpv · none");
    expect(lines[H - 3]).toContain("Harbor Lights at 4AM — Lumen Harbor");
  });
}

test("a Spotify track: source and engine in the now-playing bar, right pane and mode line, no codec", async () => {
  for (const [engine, bar] of [
    ["spotify-connect", "Spotify Connect"],
    ["librespot", "Spotify · librespot"],
  ] as const) {
    h = await storeWithFake({
      seed: (s) => {
        s.engine = engine;
        for (const t of s.lib.tracks) t.source = "spotify";
      },
    });
    t = await renderFrame(h.store, 120, 36);
    const lines = trimmed(t.captureCharFrame()).split("\n");
    const label = engine === "librespot" ? "librespot" : "Spotify Connect";
    expect(lines[35]).toEndWith(`${label} · none`);
    expect(lines[34]).toEndWith(bar);
    expect(lines.join("\n")).toContain(`Spotify · ${label}`);
    expect(lines.join("\n")).not.toContain("opus");
    t.renderer.destroy();
    t = undefined;
    h.close();
    h = undefined;
  }
});

test("below 20 rows the title bar goes away", async () => {
  h = await storeWithFake({ width: 100, height: 18 });
  t = await renderFrame(h.store, 100, 18);
  const lines = trimmed(t.captureCharFrame()).split("\n");
  expect(lines[0]).toStartWith("╭");
  expect(lines.join("\n")).not.toContain(" wv ");
});

test("clicking a sidebar entry opens its view; a double-click on a row plays it", async () => {
  h = await storeWithFake();
  t = await renderFrame(h.store, 120, 36);
  const frame = t.captureCharFrame().split("\n");
  const qy = frame.findIndex((l) => l.includes("Queue"));
  await t.mockMouse.click(4, qy);
  await h.store.idle();
  expect(h.store.ui.view.id).toBe("queue");

  await t.mockMouse.click(
    4,
    frame.findIndex((l) => l.includes("♥ Liked songs")),
  );
  await h.store.idle();
  await t.renderOnce();
  const rows = t.captureCharFrame().split("\n");
  const y = rows.findIndex((l) => l.includes("Low Tide Choir"));
  await t.mockMouse.doubleClick(40, y);
  await h.store.idle();
  const play = h.fake.calls.find((c) => c.method === "player.play");
  expect(play?.params).toEqual({ target: { liked: true }, startIndex: 2 });
  expect(h.fake.state.status).toBe("playing");
});

test("the wheel moves the cursor; clicking the progress bar seeks", async () => {
  h = await storeWithFake();
  t = await renderFrame(h.store, 120, 36);
  await t.mockMouse.scroll(40, 10, "down");
  expect(h.store.cursor().cur).toBe(3);
  // The bar spans the second now-playing row between the times.
  const barY = 36 - 2;
  const row = t.captureCharFrame().split("\n")[barY]!;
  const x0 = row.indexOf("━");
  await t.mockMouse.click(x0, barY);
  await h.store.idle();
  expect(h.fake.calls.find((c) => c.method === "player.seek")?.params).toEqual({ fraction: 0 });
  expect(h.store.toasts.at(-1)?.text).toBe("Seek 0:00");
});

test("dragging the knob seeks once, on release", async () => {
  h = await storeWithFake();
  t = await renderFrame(h.store, 120, 36);
  const barY = 34;
  const row = t.captureCharFrame().split("\n")[barY]!;
  const knob = row.indexOf("●");
  const end = row.lastIndexOf("━");
  await t.mockMouse.drag(knob, barY, end, barY);
  await h.store.idle();
  const seeks = h.fake.calls.filter((c) => c.method === "player.seek");
  expect(seeks).toHaveLength(1);
  expect(seeks[0]!.params).toEqual({ fraction: 1 });
  expect(h.store.ui.dragSeek).toBeNull();
});

test("an open palette blocks clicks on what is underneath", async () => {
  h = await storeWithFake();
  t = await renderFrame(h.store, 120, 36);
  h.store.key(":");
  await t.renderOnce();
  const frame = t.captureCharFrame().split("\n");
  // A sidebar row outside the palette box.
  await t.mockMouse.click(
    4,
    frame.findIndex((l) => l.includes("Settings")),
  );
  expect(h.store.ui.view.id).toBe("liked");
  expect(h.store.ui.overlay?.kind).toBe("palette");
});

test("the info pane toggles and warns below 90 columns", async () => {
  h = await storeWithFake({ width: 80, height: 24 });
  t = await renderFrame(h.store, 80, 24);
  h.store.key("i");
  expect(h.store.toasts.at(-1)).toMatchObject({
    level: "warn",
    text: "Info pane needs at least 90 columns — use the Lyrics view instead",
  });
  await t.renderOnce();
  expect(t.captureCharFrame()).toContain("Info pane needs at least 90");
});
