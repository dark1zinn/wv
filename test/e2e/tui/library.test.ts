import { afterEach, beforeEach, expect, test } from "bun:test";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { startTui, type TuiSession } from "./harness.ts";

/** Library views in a real terminal: search (debounced provider results), albums, playlists and lyrics. */

let fake: FakeDaemon;
let tui: TuiSession;

beforeEach(async () => {
  fake = await startFakeDaemon({ seed: (s) => void (s.config.ui.icons = "unicode") });
  tui = await startTui({ socket: fake.socket, cols: 120, rows: 36 });
  await tui.waitForText("29 tracks · merged from Spotify + YT Music", 10_000);
});

afterEach(async () => {
  await tui.close();
  fake.close();
});

const lastCall = (method: string) => fake.calls.filter((c) => c.method === method).at(-1);

/** Poll for a fake-daemon condition: the TUI runs in another process, so there is no clock or event to await. */
async function waitFor<T>(get: () => T | undefined, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

test("search: type, provider results arrive, Enter plays a hit; the query becomes a recent search", async () => {
  tui.write("1");
  await tui.waitForText(" INSERT ");
  tui.write("neon");
  await tui.waitForText("Kenji Arashi — Neon Monsoon (Deluxe) · YT Music");
  expect(tui.snapshot()).toContain("Search › “neon”");
  tui.press("Enter"); // results
  await tui.waitForText(" NORMAL ");
  tui.press("Enter"); // the first hit
  await tui.waitForText("Playing from Search › “neon”");
  const play = await waitFor(() => lastCall("player.play"), "player.play");
  expect(play.params).toMatchObject({ startIndex: 0 });
  expect(fake.state.ui.get("ui.recent_searches")).toEqual(["neon"]);
}, 30_000);

test("albums → album → play in context; playlists → linked group", async () => {
  tui.write(":");
  await tui.waitForText("Command palette");
  tui.write("go to albums");
  tui.press("Enter");
  await tui.waitForText("8 albums");
  tui.press("Enter");
  await tui.waitForText("Tidal Memory — Lumen Harbor (2024)");
  await tui.waitForText("6 tracks · 25 min");
  tui.press("Down", "Enter");
  await tui.waitForText("Playing from Albums › Tidal Memory");
  const play = await waitFor(() => lastCall("player.play"), "player.play");
  expect(play.params).toEqual({ target: { kind: "album", id: 1 }, startIndex: 1 });

  tui.write("3");
  await tui.waitForText("S = Spotify · Y = YT Music");
  tui.press("Enter");
  await tui.waitForText(/Night Drive \[S\+Y\] mirror · ✓ synced/);
  await tui.waitForText("14 tracks · 58 min");
}, 30_000);

test("lyrics full screen follows the playing track", async () => {
  tui.write("l");
  await tui.waitForText("synced via LRCLIB · [ ] seek");
  expect(tui.snapshot()).toContain("synced lyrics · LRCLIB · offset +0 ms");
  expect(tui.snapshot()).toMatch(/› I kept your number on the back of my hand/);
}, 30_000);
