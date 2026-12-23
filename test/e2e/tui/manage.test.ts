import { afterEach, beforeEach, expect, test } from "bun:test";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { startTui, type TuiSession } from "./harness.ts";

/** Downloads, Sync review, Accounts, Settings and Fix match in a real terminal (default keymap). */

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

/** Wait until the fake daemon saw `method`; returns the params of every such call. */
async function waitForCall(method: string, timeoutMs = 5000): Promise<unknown[]> {
  const deadline = Date.now() + timeoutMs;
  while (!fake.calls.some((c) => c.method === method)) {
    if (Date.now() > deadline) throw new Error(`no ${method} call`);
    await Bun.sleep(20);
  }
  return fake.calls.filter((c) => c.method === method).map((c) => c.params);
}

test("Downloads retries and cancels; Sync review skips an issue", async () => {
  tui.write("5");
  await tui.waitForText("2 active · ~/Music");
  await tui.waitForText("✗ failed · ↵ retry");
  tui.press("Down", "Down", "Enter");
  await tui.waitForText("Retrying “Mirror Factory”");
  expect(await waitForCall("downloads.retry")).toEqual([{ ids: [3] }]);
  tui.press("Up", "Up", "Del");
  await tui.waitForText("Canceled download: Velvet");
  expect(await waitForCall("downloads.cancel")).toEqual([{ ids: [1] }]);

  tui.write("8");
  await tui.waitForText("Enter: retry matching · s: skip");
  tui.press("Down");
  await tui.waitForText("Enter: review match · s: skip");
  tui.write("s");
  await tui.waitForText("Skipped: “Velvet Hours”");
  expect(await waitForCall("sync.resolve")).toEqual([{ issueId: 2, action: "skip" }]);
}, 30_000);

test("Accounts logs out after a confirmation; Settings writes config.set", async () => {
  tui.write("6");
  await tui.waitForText("Method: sp_dc cookie → web-player token");
  tui.press("Enter");
  await tui.waitForText("Log out of Spotify · web (unofficial)?");
  tui.press("Enter");
  await tui.waitForText("Logged out of Spotify web");
  expect(await waitForCall("providers.logout")).toEqual([{ provider: "spotify-web" }]);
  await tui.waitForText(/Spotify · web \(unofficial\) +○ not connected/);

  tui.write("7");
  await tui.waitForText("saved to config.toml");
  // Six rows down: the interface and Zen settings, Keymap, Theme.
  for (let i = 0; i < 6; i++) tui.press("Down");
  tui.press("Right");
  await tui.waitForText("Icons: ascii");
  expect(await waitForCall("config.set")).toEqual([{ key: "ui.icons", value: "ascii" }]);
  // The ascii icon set takes over right away (‹ › become < >).
  await tui.waitForText("< ascii");
}, 30_000);

test("Fix match lists candidates, previews and pins", async () => {
  tui.write("f");
  await tui.waitForText("Fix match · Saltwater Lines — Lumen Harbor (3:34)");
  await tui.waitForText("✓ current");
  tui.write("p");
  await tui.waitForText("Previewing 10 s of");
  tui.press("Down", "Enter");
  await tui.waitForText("Pinned match for");
  expect(await waitForCall("match.pin")).toEqual([
    { trackId: 1, service: "ytmusic", externalId: "vid1x3" },
  ]);
  expect(tui.snapshot()).not.toContain("Fix match ·");
}, 30_000);
