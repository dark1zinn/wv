import { afterEach, beforeEach, expect, test } from "bun:test";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { startTui, type TuiSession, WV_COMMAND } from "./harness.ts";

/** Default-keymap basics in a real terminal: sidebar navigation, playing, `>`, `L`, palette, help, quitting. */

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

/** Wait until the fake daemon saw `method`. */
async function waitForCall(method: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fake.calls.some((c) => c.method === method)) {
    if (Date.now() > deadline) throw new Error(`no ${method} call`);
    await Bun.sleep(20);
  }
  return fake.calls.filter((c) => c.method === method);
}

test("sidebar → Queue → Liked, then Enter plays a row, > skips, L likes", async () => {
  tui.press("S-Tab");
  // Down the sidebar to Queue: Liked songs is selected, then Albums… playlists, Queue.
  for (let i = 0; i < 11; i++) tui.press("Down");
  tui.press("Enter");
  await tui.waitForText("6 in queue · repeat all");
  await tui.waitForText("Autoplay · from YT Music radio");

  tui.write("2");
  await tui.waitForText("29 tracks · merged");
  tui.press("Down", "Down", "Enter");
  await tui.waitForText("Playing from Library › Liked songs");
  expect((await waitForCall("player.play"))[0]!.params).toEqual({
    target: { liked: true },
    startIndex: 2,
  });
  await tui.waitForText("▶ Low Tide Choir — Lumen Harbor");

  tui.write(">");
  await waitForCall("player.next");
  await tui.waitForText("▶ Tidal Memory — Lumen Harbor");

  tui.write("L");
  await waitForCall("library.like");
  await tui.waitForText(/Removed like for “Low Tide Choir”|♥ Liked “Low Tide Choir”/);
}, 30_000);

test("the wheel over the volume changes it, as a terminal reports it", async () => {
  await tui.waitForText("70%");
  const lines = tui.snapshot().split("\n");
  const y = lines.findIndex((l) => l.includes("70%"));
  const x = lines[y]!.indexOf("70%");
  // SGR mouse: button 64 is the wheel up, 65 down; cells count from 1.
  const wheel = (button: number) => tui.write(`\x1b[<${button};${x + 1};${y + 1}M`);
  wheel(64);
  wheel(64);
  await tui.waitForText("80%");
  expect((await waitForCall("player.volume")).at(-1)!.params).toEqual({ value: 80 });
  wheel(65);
  await tui.waitForText("75%");
}, 30_000);

test("the palette runs a command; help opens and closes", async () => {
  tui.write(":");
  await tui.waitForText("Command palette");
  await tui.waitForText(" COMMAND ");
  tui.write("downloads");
  await tui.waitForText("Go to Downloads");
  tui.press("Enter");
  await tui.waitForText("Library"); // the crumb changed
  await tui.waitForText(/wv {2}Downloads/);
  expect(tui.snapshot()).not.toContain("Command palette");

  tui.write("?");
  await tui.waitForText("Help · keymap: default");
  tui.press("Esc");
  for (let i = 0; i < 50 && tui.snapshot().includes("Help · keymap"); i++) await Bun.sleep(20);
  expect(tui.snapshot()).not.toContain("Help · keymap");
}, 30_000);

test("q leaves the alternate screen and says the daemon keeps playing", async () => {
  tui.write("q");
  expect(await tui.exited).toBe(0);
  expect(tui.screen.altScreen).toBe(false);
  expect(tui.snapshot()).toContain("wv: TUI closed — wvd keeps playing in the background");
  expect(fake.calls.some((c) => c.method === "system.shutdown")).toBe(false);
}, 30_000);

test("Q stops the daemon", async () => {
  tui.write("Q");
  expect(await tui.exited).toBe(0);
  expect(tui.snapshot()).toContain("wv: TUI closed — daemon stopped");
  expect(fake.calls.some((c) => c.method === "system.shutdown")).toBe(true);
}, 30_000);

test("losing the daemon exits with the daemon-unavailable code", async () => {
  fake.close();
  expect(await tui.exited).toBe(6);
  expect(tui.screen.altScreen).toBe(false);
  expect(tui.snapshot()).toContain("wv: lost the connection to wvd");
}, 30_000);

test("closing the terminal window ends the process and its daemon connection", async () => {
  await tui.close();
  // stderr elsewhere (`wv 2>log`): writing to a dead terminal would end the process by itself.
  tui = await startTui({
    socket: fake.socket,
    command: ["sh", "-c", 'exec "$@" 2>/dev/null', "sh", ...WV_COMMAND],
  });
  await tui.waitForText("29 tracks · merged", 10_000);
  tui.proc.terminal!.close();
  expect(await Promise.race([tui.exited.then(() => true), Bun.sleep(5000)])).toBe(true);
}, 30_000);
