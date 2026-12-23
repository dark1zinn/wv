import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect } from "../../../src/ipc/client.ts";
import { type FakeDaemon, startFakeDaemon } from "../../fakes/daemon.ts";
import { startTui } from "./harness.ts";

/** Smoke test: bare `wv` in a terminal opens the TUI against the (fake) daemon and `q` leaves it running. */

let fake: FakeDaemon;
beforeAll(async () => {
  fake = await startFakeDaemon();
});
afterAll(() => fake.close());

test("the TUI starts, shows the frame and quits with q", async () => {
  const tui = await startTui({ socket: fake.socket, cols: 100, rows: 30 });
  try {
    await tui.waitForText("NORMAL", 10_000);
    const lines = tui.screen.lines();
    // The ` wv ` label, then the breadcrumb of the startup view.
    expect(lines[0]).toStartWith("  wv  Library › Liked songs");
    expect(lines.at(-1)).toStartWith(" NORMAL ");
    expect(lines.at(-1)).toEndWith("mpv · none");
    expect(tui.screen.altScreen).toBe(true);

    tui.write("q");
    expect(await tui.exited).toBe(0);
    // The terminal is handed back: alternate screen left.
    expect(tui.screen.altScreen).toBe(false);
  } finally {
    await tui.close();
  }
  expect(fake.calls.map((c) => c.method)).toContain("system.hello");
  expect(fake.mutations()).toEqual([]);
  // The TUI hung up, and the daemon still serves: a fresh client connects.
  // A real process: the server sees the hang-up asynchronously, shortly after the exit.
  for (let i = 0; i < 50 && fake.connections > 0; i++) await Bun.sleep(20);
  expect(fake.connections).toBe(0);
  const client = await connect({ socket: fake.socket, client: "cli" });
  expect((await client.call("player.state", {})).status).toBe("paused");
  client.close();
}, 20_000);
