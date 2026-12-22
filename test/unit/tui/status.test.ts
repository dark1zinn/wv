import { afterEach, describe, expect, test } from "bun:test";
import { OFFLINE_TOAST, ONLINE_TOAST, type Store } from "../../../src/tui/store/index.ts";
import { type Harness, storeWithFake } from "./helpers.tsx";
import { record } from "./paint.ts";

/** Live state the shell reports on its own: the layout setting, the network and logins that expire. */

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

/** Wait for something a notification does (they arrive on the socket, outside `idle()`). */
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

const lines = (s: Store) => record(s).frame().split("\n");

describe("ui.layout", () => {
  test("Settings switches the layout live: compact drops the info pane, wide brings it back", async () => {
    h = await storeWithFake({ width: 120, height: 36 });
    const s = h.store;
    s.ui.focus = "right";
    s.goView({ id: "settings", arg: "" });
    const at = s.rows().findIndex((r) => r.type === "item" && r.id === "ui.layout");
    s.cursor().cur = at;
    s.key("Enter");
    await until(() => s.config.ui.layout === "compact");
    expect(h.fake.state.config.ui.layout).toBe("compact");
    expect(s.geo()).toMatchObject({ SW: 5, RW: 0, compactSidebar: true });
    expect(lines(s).join("\n")).not.toContain("Now playing");

    await s.idle();
    s.key("i"); // off
    s.key("i"); // on again, but compact has no room for it
    expect(s.toasts.at(-1)?.text).toStartWith("The compact layout has no info pane");

    s.key("Enter");
    await until(() => s.config.ui.layout === "wide");
    // Wide shows the info pane even after `i` turned it off, and at a width auto would hide it.
    s.resize(100, 30);
    expect(s.geo()).toMatchObject({ SW: 24, RW: 36 });
    expect(lines(s).join("\n")).toContain("Now playing");
  });

  test("a store started with the wide layout shows the info pane below 120 columns", async () => {
    h = await storeWithFake({
      width: 100,
      height: 30,
      seed: (st) => void (st.config.ui.layout = "wide"),
    });
    expect(h.store.geo().RW).toBe(36);
  });
});

describe("network", () => {
  test("offline: a badge with the word in the title bar, one toast per change", async () => {
    h = await storeWithFake({ width: 120, height: 36 });
    const s = h.store;
    expect(s.d.network).toEqual({ online: true });
    expect(s.toasts).toEqual([]);

    h.fake.setOnline(false);
    await until(() => s.d.network?.online === false);
    expect(lines(s)[0]).toContain("⊘ offline");
    // The same state again (a repeated notification) says nothing new.
    h.fake.setOnline(false);
    h.fake.setOnline(true);
    await until(() => s.d.network?.online === true);
    expect(s.toasts.map((t) => [t.level, t.text])).toEqual([
      ["warn", OFFLINE_TOAST],
      ["info", ONLINE_TOAST],
    ]);
    expect(lines(s)[0]).not.toContain("offline");
  });

  test("YouTube failing: a badge until its songs load again; offline goes first", async () => {
    h = await storeWithFake({ width: 120, height: 36 });
    const s = h.store;
    h.fake.setYoutubeFailing(true);
    await until(() => s.d.network?.youtubeFailing === true);
    expect(lines(s)[0]).toContain("⚠ YouTube failing");
    h.fake.setOnline(false);
    await until(() => s.d.network?.online === false);
    expect(lines(s)[0]).toContain("⊘ offline");
    expect(lines(s)[0]).not.toContain("YouTube failing");
    h.fake.setOnline(true);
    h.fake.setYoutubeFailing(true);
    h.fake.setYoutubeFailing(false);
    await until(() => s.d.network?.online === true && !s.d.network.youtubeFailing);
    expect(lines(s)[0]).not.toContain("YouTube failing");
  });

  test("offline at start: the badge, no toast; without a title bar it moves to the mode line", async () => {
    h = await storeWithFake({ width: 100, height: 18, seed: (st) => void (st.online = false) });
    const s = h.store;
    expect(s.toasts).toEqual([]);
    expect(lines(s).at(-1)).toContain("⊘ offline");
  });
});

describe("a login that expires while the TUI runs", () => {
  test("one toast naming the account; Enter opens it in Accounts", async () => {
    h = await storeWithFake();
    const s = h.store;
    h.fake.setProvider("spotify-web", { state: "needs-login", message: "cookie expired" });
    await until(() => s.toasts.length > 0);
    // A repeated notice of the same expiry stays quiet.
    h.fake.setProvider("spotify-web", { state: "needs-login", message: "still expired" });
    await until(
      () => s.d.providers.find((p) => p.id === "spotify-web")?.message === "still expired",
    );
    expect(s.toasts.map((t) => t.text)).toEqual([
      "Spotify · web (unofficial): the login for Demo Listener expired · Enter opens Accounts",
    ]);
    expect(lines(s).join("\n")).toContain("warning · Esc to dismiss");
    // It stays past the usual 4 s: it is waiting for Enter.
    h.clock.advance(10_000);
    expect(s.toasts).toHaveLength(1);

    s.key("Enter");
    expect(s.ui.view.id).toBe("accounts");
    expect(s.currentRow()).toMatchObject({ type: "item", id: "spotify-web" });
    expect(s.toasts).toEqual([]);
    // Enter works as usual again: on the provider row it starts the login.
    s.key("Enter");
    await s.idle();
    expect(h.fake.calls.some((c) => c.method === "providers.login.begin")).toBe(true);
  });

  test("Esc dismisses it; logging in again takes it away", async () => {
    h = await storeWithFake();
    const s = h.store;
    h.fake.setProvider("ytmusic", { state: "needs-login" });
    await until(() => s.toasts.length === 1);
    s.key("Esc");
    expect(s.toasts).toEqual([]);

    h.fake.setProvider("ytmusic", { state: "ok" });
    h.fake.setProvider("ytmusic", { state: "needs-login" });
    await until(() => s.toasts.length === 1);
    h.fake.setProvider("ytmusic", { state: "ok" });
    await until(() => s.toasts.length === 0);
    // Enter plays again instead of opening Accounts.
    s.key("Enter");
    expect(s.ui.view.id).not.toBe("accounts");
  });

  test("no toast for a login that never existed", async () => {
    h = await storeWithFake({
      seed: (st) => {
        const p = st.lib.providers.find((x) => x.id === "spotify-api")!;
        p.state = "anonymous";
        p.account = null;
      },
    });
    const s = h.store;
    h.fake.setProvider("spotify-api", { state: "needs-login" });
    await until(() => s.d.providers.find((p) => p.id === "spotify-api")?.state === "needs-login");
    await s.idle();
    expect(s.toasts).toEqual([]);
  });
});
