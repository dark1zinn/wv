import { afterEach, describe, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import { LOCAL_ONLY_TOAST } from "../../../src/tui/components/fixmatch.ts";
import type { Store } from "../../../src/tui/store/index.ts";
import type { Row, Seg } from "../../../src/tui/views/types.ts";
import { MUSIC_ROOT } from "../../fixtures/tui/library.ts";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";

/** Downloads, Sync review, Accounts, Settings and the Fix match dialog against the fake daemon. */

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

/** A row's visible text (segments joined by a space). */
const text = (r: Row | undefined): string =>
  r?.type === "item"
    ? r.segs
        .map((s) => s.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
const texts = (s: Store) => s.rows().map(text);
const detail = (s: Store) =>
  (s.view().detail?.(s.currentRow()!, s.ctx()) ?? []).map((l: Seg[]) =>
    l.map((x) => x.text).join(""),
  );
const calls = (hh: Harness, method: string) =>
  hh.fake.calls.filter((c) => c.method === method).map((c) => c.params);
const lastToast = (s: Store) => s.toasts.at(-1)?.text;

/** Wait for something a notification does (they arrive on the socket, outside `idle()`). */
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

async function open(view: "downloads" | "sync" | "accounts" | "settings", opts = {}) {
  h = await storeWithFake(opts);
  h.store.goView({ id: view, arg: "" });
  await h.store.idle();
  return h.store;
}

describe("Downloads", () => {
  test("rows, bars, foot and the detail footer", async () => {
    const s = await open("downloads");
    expect(texts(s)).toEqual([
      "Velvet Hours — Mara Quell █████ ░░░░░░░ 42% 2.1 MB/s · 0:06",
      "Pine & Copper — Oslo Driftwood ░░░░░░░░░░░░ queued",
      "Mirror Factory — Sabrina Coil ██ ░░░░░░░░░░ ✗ failed · ↵ retry",
      "Saltwater Lines — Lumen Harbor ✓ done · opus",
    ]);
    expect(s.view().foot?.(s.ctx())).toBe("2 active · ~/Music");
    expect(detail(s)).toEqual([
      "Velvet Hours — Mara Quell · Low Light Rituals",
      "→ ~/Music/Mara Quell/Low Light Rituals (2025)/Velvet Hours.opus",
    ]);
    s.key("Down");
    s.key("Down");
    expect(detail(s)[1]).toBe("HTTP 403 — stream URL expired; will re-resolve on retry");
    s.key("Down");
    expect(detail(s)[1]).toBe(
      `→ ${MUSIC_ROOT}/Lumen Harbor/Tidal Memory (2024)/01 - Saltwater Lines.opus`,
    );
  });

  test("the cursor stays on its download when the list reorders", async () => {
    const s = await open("downloads");
    s.key("Down");
    const id = (s.currentRow() as { id: string }).id;
    const d = s.d.downloads!;
    s.d.downloads = { ...d, jobs: [...d.jobs.slice(1), d.jobs[0]!] };
    s.invalidate();
    expect((s.currentRow() as { id: string }).id).toBe(id);
    expect(s.cursor().cur).toBe(0);
  });

  test("download.progress patches the row live", async () => {
    const s = await open("downloads");
    const job = h!.fake.state.lib.downloads[0]!;
    const { track: _t, ...rest } = job;
    h!.fake.emit("download.progress", { ...rest, progress: 0.75, speedBps: 850_000, etaS: 75 });
    await until(() => texts(s)[0]!.includes("75%"));
    expect(texts(s)[0]).toEndWith("75% 850 kB/s · 1:15");
    h!.fake.emit("download.progress", {
      ...rest,
      status: "done",
      progress: 1,
      path: "/music/x.opus",
    });
    await until(() => texts(s)[0]!.includes("done"));
    expect(s.view().foot?.(s.ctx())).toBe("1 active · ~/Music");
  });

  test("a queued job waiting for its next attempt counts down", async () => {
    h = await storeWithFake({
      seed: (st) => void (st.lib.downloads[1]!.nextAt = Date.UTC(2026, 11, 1, 12, 1, 30)),
    });
    h.store.goView({ id: "downloads", arg: "" });
    await h.store.idle();
    expect(texts(h.store)[1]).toEndWith("queued · retry in 1:30");
    h.clock.advance(1000);
    expect(texts(h.store)[1]).toEndWith("queued · retry in 1:29");
  });

  test("Enter retries a failed job at once; on a finished one it says where it is", async () => {
    const s = await open("downloads");
    s.key("Down");
    s.key("Down");
    s.key("Enter");
    expect(texts(s)[2]).toContain("queued");
    expect(lastToast(s)).toBe("Retrying “Mirror Factory” with a fresh stream URL");
    await s.idle();
    expect(calls(h!, "downloads.retry")).toEqual([{ ids: [3] }]);
    expect(h!.fake.state.lib.downloads[2]!.status).toBe("queued");
    expect(texts(s)[2]).toContain("queued");

    s.key("Down");
    s.key("Enter");
    expect(lastToast(s)).toBe(
      `Saved: ${MUSIC_ROOT}/Lumen Harbor/Tidal Memory (2024)/01 - Saltwater Lines.opus`,
    );
  });

  test("remove cancels queued and running jobs only", async () => {
    const s = await open("downloads");
    s.key("Del");
    expect(texts(s)).toHaveLength(3);
    expect(lastToast(s)).toBe("Canceled download: Velvet Hours");
    await s.idle();
    expect(calls(h!, "downloads.cancel")).toEqual([{ ids: [1] }]);
    expect(texts(s)).toHaveLength(3);
    expect(s.view().foot?.(s.ctx())).toBe("1 active · ~/Music");

    s.key("Down"); // the failed job
    s.key("Del");
    expect(s.toasts.at(-1)).toMatchObject({
      level: "warn",
      text: "Only queued and running downloads can be canceled",
    });
    expect(calls(h!, "downloads.cancel")).toHaveLength(1);
  });

  test("a failed cancel brings the row back", async () => {
    const s = await open("downloads");
    h!.fake.state.failures.set("downloads.cancel", "database is locked");
    s.key("Del");
    expect(texts(s)).toHaveLength(3);
    await s.idle();
    expect(texts(s)).toHaveLength(4);
    expect(s.toasts.some((x) => x.level === "error" && x.text === "database is locked")).toBe(true);
  });

  test("empty list", async () => {
    h = await storeWithFake({ seed: (st) => void (st.lib.downloads = []) });
    h.store.goView({ id: "downloads", arg: "" });
    await h.store.idle();
    expect(h.store.rows()).toEqual([]);
    expect(h.store.view().empty?.(h.store.ctx())).toBe(
      "No downloads yet — press D on a track to download it",
    );
    expect(h.store.view().foot?.(h.store.ctx())).toBe("0 active · ~/Music");
  });
});

describe("Sync review", () => {
  test("issues with glyphs, the dry run while it checks, and the detail footer", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.goView({ id: "sync", arg: "" });
    expect(s.rows()[0]).toEqual({ type: "header", text: "checking…", style: "note" });
    await s.idle();
    expect(calls(h, "playlists.sync")).toEqual([{ dryRun: true }]);
    expect(texts(s)).toEqual([
      "✗ “Glass Engines (Live at Hall 4)” has no confident match on Spotify",
      "⚠ “Velvet Hours” matched a YT Music video at 0.63",
      "✗ Couldn’t add “Platform 9 Drift” to “Gym Mix” on YT Music",
    ]);
    expect(detail(s)).toEqual([
      "“Glass Engines (Live at Hall 4)” has no confident match on Spotify",
      "Road Trip 2026",
      "Enter: retry matching · s: skip",
    ]);
    s.key("Down");
    expect(detail(s).slice(1)).toEqual(["Liked songs", "Enter: review match · s: skip"]);
    s.key("Down");
    expect(detail(s).slice(1)).toEqual([
      "Gym Mix · rate limited; retry scheduled",
      "Enter: retry · s: skip",
    ]);
    expect(s.view().foot?.(s.ctx())).toBe("Enter resolves the selected item");
  });

  test("the cursor stays on its issue when the check's line goes and plans appear above", async () => {
    h = await storeWithFake();
    const s = h.store;
    const on = () => (s.currentRow() as { id: string }).id;
    s.goView({ id: "sync", arg: "" });
    expect(on()).toBe("i1");
    await s.idle();
    expect(s.rows()[0]?.type).toBe("item");
    expect(on()).toBe("i1");

    s.key("Down");
    expect(on()).toBe("i2");
    s.d.issues.unshift({ ...s.d.issues[0]!, id: 99 });
    s.invalidate();
    expect(on()).toBe("i2");
    // The row itself goes: the next one takes its place.
    s.d.issues = s.d.issues.filter((i) => i.id !== 2);
    s.invalidate();
    expect(on()).toBe("i3");
  });

  test("Enter on a Spotify match retries it and points to wv link", async () => {
    const s = await open("sync");
    s.key("Enter");
    expect(texts(s)).toHaveLength(2);
    expect(lastToast(s)).toContain(
      'wv link "Glass Engines (Live at Hall 4)" --service spotify --id <id>',
    );
    await s.idle();
    expect(calls(h!, "sync.resolve")).toEqual([{ issueId: 1, action: "retry" }]);
    expect(texts(s)).toHaveLength(2);
  });

  test("Enter on a YouTube Music match opens Fix match and links the chosen video", async () => {
    const s = await open("sync");
    s.key("Down");
    s.key("Enter");
    const o = s.ui.overlay;
    expect(o?.kind === "dialog" && o.dialog.title).toBe(
      "Fix match · Velvet Hours — Mara Quell (3:48)",
    );
    await s.idle();
    s.key("Up"); // from the current link to the official audio
    s.key("Enter");
    expect(s.ui.overlay).toBeNull();
    await s.idle();
    const velvet = h!.fake.state.lib.tracks.find((x) => x.title === "Velvet Hours")!;
    expect(calls(h!, "sync.resolve")).toEqual([
      { issueId: 2, action: "link", externalId: `vid${velvet.id}x2` },
    ]);
    expect(calls(h!, "match.pin")).toEqual([]);
    expect(texts(s)).toHaveLength(2);
  });

  test("Enter retries a failed write; s skips", async () => {
    const s = await open("sync");
    s.key("Down");
    s.key("Down");
    s.key("Enter");
    expect(lastToast(s)).toBe("Resolved: retry · the next sync writes it again");
    s.key("s");
    await s.idle();
    expect(calls(h!, "sync.resolve")).toEqual([
      { issueId: 3, action: "retry" },
      { issueId: 2, action: "skip" },
    ]);
    expect(lastToast(s)).toBe("Skipped: “Velvet Hours” matched a YT Music video at 0.63");
    expect(texts(s)).toHaveLength(1);
    expect(h!.fake.calls.some((c) => c.method === "player.shuffle")).toBe(false);
  });

  test("the / filter narrows the issues", async () => {
    const s = await open("sync");
    s.key("/");
    for (const k of "Gym") s.key(k);
    s.key("Enter");
    expect(texts(s)).toEqual(["✗ Couldn’t add “Platform 9 Drift” to “Gym Mix” on YT Music"]);
  });

  test("a pending plan applies after a confirmation", async () => {
    const s = await open("sync", {
      seed: (st: Harness["fake"]["state"]) => {
        // The YouTube side of Night Drive lost two tracks (one of them isn’t on YouTube Music), and the group waits for its first approval.
        st.lib.playlists[1]!.trackIds = st.lib.playlists[1]!.trackIds.slice(2);
        st.lib.groups[0]!.confirmed = false;
      },
    });
    expect(texts(s)[0]).toBe("↻ Night Drive: +1 → YT Music, 1 unmatched");
    expect(detail(s)).toEqual([
      "Night Drive: +1 → YT Music, 1 unmatched",
      "mirror · Night Drive (Spotify) + Night Drive (YT Music) · first run needs your approval",
      "Enter: apply · s: skip",
    ]);
    s.key("Enter");
    const o = s.ui.overlay;
    expect(o?.kind === "dialog" && o.dialog.title).toBe("Apply sync plan · Night Drive");
    t = await renderFrame(s, 120, 36);
    const frame = t.captureCharFrame();
    expect(frame).toContain("This writes to your accounts:");
    expect(frame).toContain("YT Music · “Night Drive”  +1 −0");
    expect(frame).toContain("⚠ 1 without a confident match (they stay in Sync review)");
    expect(frame).toContain("↵ apply · Esc cancel");
    s.key("Enter");
    expect(s.ui.overlay).toBeNull();
    expect(texts(s)[0]).not.toContain("Night Drive");
    await s.idle();
    expect(calls(h!, "playlists.sync").at(-1)).toEqual({ groupId: 1, confirm: true });
    expect(s.toasts.map((x) => x.text)).toContain("Synced Night Drive");
  });

  test("Esc cancels the plan dialog without writing", async () => {
    const s = await open("sync", {
      seed: (st: Harness["fake"]["state"]) =>
        void (st.lib.playlists[1]!.trackIds = st.lib.playlists[1]!.trackIds.slice(1)),
    });
    s.key("Enter");
    s.key("Esc");
    await s.idle();
    expect(s.ui.overlay).toBeNull();
    expect(calls(h!, "playlists.sync")).toEqual([{ dryRun: true }]);
  });

  test("nothing to review", async () => {
    h = await storeWithFake({ seed: (st) => void (st.lib.issues = []) });
    h.store.goView({ id: "sync", arg: "" });
    await h.store.idle();
    expect(h.store.rows()).toEqual([]);
    expect(h.store.view().empty?.(h.store.ctx())).toBe(
      "✓ Nothing to review — linked playlists are in sync",
    );
  });
});

describe("Accounts", () => {
  test("rows, statuses and the detail footer", async () => {
    const s = await open("accounts");
    expect(texts(s)).toEqual([
      "Spotify · web (unofficial) ● connected",
      "Spotify · official API ◐ expires in 12 days",
      "YouTube Music ● connected",
      `Local library ● ${MUSIC_ROOT} · 16 files`,
      "Discord presence ○ waiting for Discord",
    ]);
    expect(detail(s)).toEqual([
      "Spotify · web (unofficial) · Demo Listener",
      "Method: sp_dc cookie → web-player token",
      "Roles: metadata · library",
      "Enter: log out",
    ]);
    s.key("Down");
    expect(detail(s)[3]).toBe("Refresh token expires in 12 days — Enter: log in again");
    s.key("Down");
    expect(detail(s)[2]).toBe("Roles: metadata · library · audio source");
    expect(s.view().foot?.(s.ctx())).toBe(
      "Enter: log in / log out · tokens live in the OS keyring",
    );
  });

  test("with Spotify as the source, the official API row says so and why it can't play", async () => {
    const s = await open("accounts", {
      seed: (st: Harness["fake"]["state"]) => {
        st.config.sources.spotify.enabled = true;
        st.spotify.problem = "Spotify Premium required";
      },
    });
    expect(texts(s)[1]).toBe("Spotify · official API ⚠ expires in 12 days · source can’t play");
    s.key("Down");
    expect(detail(s)[3]).toBe(
      "Audio source: Spotify via Spotify Connect — Spotify Premium required · YT Music plays meanwhile",
    );
    h!.fake.state.spotify.problem = null;
    h!.fake.emit("auth.changed", s.d.providers[1]!);
    await until(() => !s.spotifySource().data?.problem);
    expect(texts(s)[1]).toBe("Spotify · official API ◐ expires in 12 days · audio source");
    expect(detail(s)[3]).toBe("Audio source: Spotify via Spotify Connect");
  });

  test("log out asks first; Esc keeps the login", async () => {
    const s = await open("accounts");
    s.key("Enter");
    const o = s.ui.overlay;
    expect(o?.kind === "dialog" && o.dialog.title).toBe("Log out");
    t = await renderFrame(s, 120, 36);
    expect(t.captureCharFrame()).toContain("Log out of Spotify · web (unofficial)?");
    expect(t.captureCharFrame()).toContain("↵ log out · Esc cancel");
    s.key("Esc");
    await s.idle();
    expect(calls(h!, "providers.logout")).toEqual([]);

    s.key("Enter");
    s.key("Enter");
    await s.idle();
    expect(calls(h!, "providers.logout")).toEqual([{ provider: "spotify-web" }]);
    expect(lastToast(s)).toBe("Logged out of Spotify web · cookie removed from keyring");
    expect(texts(s)[0]).toBe("Spotify · web (unofficial) ○ not connected");
    expect(detail(s)[3]).toBe("Enter: log in");
  });

  test("log in follows the login with polls and copies the page to open", async () => {
    const copied: string[] = [];
    h = await storeWithFake({
      deps: {
        copy: (x) => copied.push(x) > 0,
        env: { DISPLAY: ":0", HOME: "/nonexistent/home" },
      },
      seed: (st) => void (st.loginPolls = 2),
    });
    const s = h.store;
    s.goView({ id: "accounts", arg: "" });
    s.key("Down");
    s.key("Enter");
    expect(texts(s)[1]).toBe("Spotify · official API ◐ logging in…");
    await s.idle();
    await until(() => texts(s)[1] === "Spotify · official API ● connected");
    expect(calls(h, "providers.login.begin")).toEqual([
      { provider: "spotify-api", env: { DISPLAY: ":0" } },
    ]);
    expect(calls(h, "providers.login.poll")).toHaveLength(3);
    expect(copied).toEqual(["https://accounts.example.test/authorize?client=wv"]);
    const msgs = s.messages.map((m) => m.text);
    expect(msgs).toContain(
      "Open https://accounts.example.test/authorize?client=wv to log in (copied to the clipboard)",
    );
    expect(msgs).toContain(
      "Logged in to Spotify · official API as Demo Listener · pulling the library in the background",
    );
  });

  test("a failed login is an error toast; remove cancels a pending one", async () => {
    h = await storeWithFake({
      seed: (st) => {
        st.loginResult = "failed";
        st.lib.providers[2]!.state = "anonymous";
        st.lib.providers[2]!.account = null;
      },
    });
    const s = h.store;
    s.goView({ id: "accounts", arg: "" });
    await s.idle();
    s.key("Down");
    s.key("Down");
    expect(texts(s)[2]).toBe("YouTube Music ○ not connected");
    s.key("Enter");
    await s.idle();
    expect(s.toasts.at(-1)).toMatchObject({
      level: "error",
      text: "YouTube Music login failed: the browser has no cookies for this site",
    });

    h.fake.state.loginPolls = 1000;
    s.key("Enter");
    await until(() => calls(h!, "providers.login.poll").length > 2);
    s.key("Del");
    await s.idle();
    expect(calls(h, "providers.login.cancel")).toEqual([{ loginId: "login-2" }]);
    expect(lastToast(s)).toBe("YouTube Music login canceled");
    expect(texts(s)[2]).toBe("YouTube Music ○ not connected");
  });

  test("a login missing from the default browser lets the user pick another one", async () => {
    h = await storeWithFake({
      seed: (st) => {
        st.loginBrowsers = {
          preferred: "firefox",
          found: ["chrome", "firefox", "brave"],
          loggedIn: "brave",
        };
        st.lib.providers[2]!.state = "anonymous";
        st.lib.providers[2]!.account = null;
      },
    });
    const s = h.store;
    s.goView({ id: "accounts", arg: "" });
    await s.idle();
    s.key("Down");
    s.key("Down");
    s.key("Enter");
    await until(() => s.ui.overlay !== null);
    t = await renderFrame(s, 120, 36);
    const frame = t.captureCharFrame();
    expect(frame).toContain("firefox has no login");
    expect(frame).toContain("> Chrome");
    // Chrome has none either: what's left is offered.
    s.key("Enter");
    await until(() => calls(h!, "providers.login.begin").length === 2 && s.ui.overlay !== null);
    s.key("Enter");
    await until(() => texts(s)[2] === "YouTube Music ● connected");
    expect(
      calls(h, "providers.login.begin").map((c) => (c as { browser?: string }).browser),
    ).toEqual([undefined, "chrome", "brave"]);
  });

  test("a login asks first when the default browser is unknown; Esc drops it", async () => {
    h = await storeWithFake({
      seed: (st) => {
        st.loginBrowsers = { preferred: null, found: ["chrome", "firefox"], loggedIn: "firefox" };
        st.lib.providers[2]!.state = "anonymous";
        st.lib.providers[2]!.account = null;
      },
    });
    const s = h.store;
    s.goView({ id: "accounts", arg: "" });
    await s.idle();
    s.key("Down");
    s.key("Down");
    s.key("Enter");
    await until(() => s.ui.overlay !== null);
    s.key("Esc");
    expect(s.ui.overlay).toBeNull();
    expect(texts(s)[2]).toBe("YouTube Music ○ not connected");
    s.key("Enter");
    await until(() => s.ui.overlay !== null);
    s.key("Down");
    s.key("Enter");
    await until(() => texts(s)[2] === "YouTube Music ● connected");
  });

  test("Enter on the local library rescans; on Discord it turns presence off and on", async () => {
    const s = await open("accounts");
    for (let i = 0; i < 3; i++) s.key("Down");
    s.key("Enter");
    expect(lastToast(s)).toBe(`Scanning ${MUSIC_ROOT}…`);
    await s.idle();
    expect(calls(h!, "library.scan")).toEqual([{}]);
    expect(lastToast(s)).toBe("Library rescanned · 16 files");
    s.key("Down");
    expect(detail(s)).toEqual([
      "Discord presence",
      "Method: local IPC · discord-ipc socket",
      "State: ○ waiting for Discord",
      "Showing: nothing until Discord runs",
      "Enter: turn presence off",
    ]);
    s.key("Enter");
    expect(texts(s)[4]).toBe("Discord presence ○ off");
    await s.idle();
    expect(calls(h!, "discord.set")).toEqual([{ enabled: false }]);
    expect(h!.fake.state.config.discord.enabled).toBe(false);
    expect(lastToast(s)).toBe("Discord presence off");
    expect(detail(s).slice(2)).toEqual([
      "State: ○ off",
      "Showing: nothing",
      "Enter: turn presence on",
    ]);
    s.key("Enter");
    await s.idle();
    expect(calls(h!, "discord.set")).toEqual([{ enabled: false }, { enabled: true }]);
    expect(lastToast(s)).toBe("Discord presence on · shown when Discord starts");
    expect(texts(s)[4]).toBe("Discord presence ○ waiting for Discord");
  });

  test("Discord row: connected shows what Discord shows; private mode says it hides it", async () => {
    const s = await open("accounts", {
      seed: (st: Harness["fake"]["state"]) => {
        st.discord.running = true;
        st.status = "playing";
      },
    });
    for (let i = 0; i < 4; i++) s.key("Down");
    const tr = h!.fake.snapshot().track!;
    expect(texts(s)[4]).toBe("Discord presence ◆ connected");
    expect(detail(s)[3]).toBe(`Showing: ${tr.title} · ${tr.artists.join(", ")}`);
    s.key("P");
    await s.idle();
    expect(texts(s)[4]).toBe("Discord presence ◇ private mode · presence hidden");
    expect(detail(s)[3]).toBe("Showing: nothing until private mode is turned off");
  });
});

describe("Settings", () => {
  /** The row labelled `label` as text. */
  const setting = (s: Store, label: string) => texts(s).find((x) => x.startsWith(`${label} ‹`));
  /** Put the cursor on that row. */
  const select = (s: Store, label: string) => {
    s.cursor().cur = texts(s).findIndex((x) => x.startsWith(`${label} ‹`));
  };

  test("rows show config values; the detail lists the options", async () => {
    const s = await open("settings");
    expect(texts(s).slice(0, 9)).toEqual([
      "Interface ‹ classic ›",
      "Zen background ‹ cover ›",
      "Zen lyric lines ‹ 3 ›",
      "Zen hints ‹ auto ›",
      "Keymap ‹ default ›",
      "Theme ‹ auto ›",
      "Icons ‹ unicode ›",
      "Layout ‹ auto ›",
      "Reduce motion ‹ off ›",
    ]);
    expect(texts(s).slice(11, 16)).toEqual([
      "Discord presence ‹ on ›",
      "Discord private mode ‹ off ›",
      "Presence when paused ‹ off ›",
      "Notifications ‹ track-change ›",
      "Media keys (MPRIS) ‹ on ›",
    ]);
    select(s, "Keymap");
    expect(detail(s)).toEqual([
      "Keymap",
      "Opt-in vim or helix navigation",
      "Options: default · vim · helix",
    ]);
    select(s, "Album art");
    expect(detail(s)[1]).toBe(
      "Detected: none: images not detected · a change applies on the next start",
    );
    expect(s.view().foot?.(s.ctx())).toBe("Enter / ← → change the value · saved to config.toml");
    expect(s.view().hint?.(s.ctx())).toBe("↵ / ← → change value · Tab panes · ? help");
  });

  test("Enter and → pick the next value, ← the previous, through config.set", async () => {
    const s = await open("settings");
    select(s, "Keymap");
    s.key("Enter");
    expect(setting(s, "Keymap")).toBe("Keymap ‹ vim ›");
    await s.idle();
    expect(calls(h!, "config.set")).toEqual([{ key: "ui.keymap", value: "vim" }]);
    expect(lastToast(s)).toBe("Keymap: vim");
    expect(s.engine.keymap).toBe("vim");

    s.key("j"); // vim now
    s.key("Left");
    s.key("l");
    await s.idle();
    expect(calls(h!, "config.set").slice(1)).toEqual([
      { key: "ui.theme", value: "mono" },
      { key: "ui.theme", value: "auto" },
    ]);
    expect(s.ui.focus).toBe("main");
    expect(h!.fake.state.config.ui.theme).toBe("auto");
  });

  test("lists and booleans cycle; a restart-only key says so", async () => {
    const s = await open("settings", {
      seed: (st: Harness["fake"]["state"]) => void st.restartKeys.push("sources.order"),
    });
    select(s, "Audio sources");
    expect(setting(s, "Audio sources")).toBe("Audio sources ‹ local, ytmusic ›");
    s.key("Right");
    await s.idle();
    expect(calls(h!, "config.set")).toEqual([
      { key: "sources.order", value: ["local", "spotify", "ytmusic"] },
    ]);
    expect(lastToast(s)).toBe(
      "Audio sources: local, spotify, ytmusic · restart the daemon to apply",
    );
    expect(setting(s, "Audio sources")).toBe("Audio sources ‹ local, spotify, ytmusic ›");
    s.key("Up");
    s.key("Up");
    s.key("Enter");
    await s.idle();
    expect(calls(h!, "config.set").at(-1)).toEqual({ key: "likes.write_to", value: "primary" });
  });

  test("Spotify rows apply live; the device cycles automatic, the devices online and an offline configured one", async () => {
    const s = await open("settings", {
      seed: (st: Harness["fake"]["state"]) => {
        st.config.sources.spotify.device = "Old Speaker";
        st.spotify.devices = [
          { name: "Kitchen", type: "Speaker", active: true, restricted: false },
          { name: "Work PC", type: "Computer", active: false, restricted: true },
        ];
      },
    });
    expect(texts(s).slice(19, 22)).toEqual([
      "Play from Spotify ‹ off ›",
      "Spotify engine ‹ spotify-connect ›",
      "Spotify device ‹ Old Speaker (offline) ›",
    ]);
    select(s, "Spotify device");
    expect(detail(s)[2]).toBe("Options: automatic · Kitchen · Work PC · Old Speaker (offline)");
    s.key("Left");
    expect(setting(s, "Spotify device")).toBe("Spotify device ‹ Work PC ›");
    s.key("Right");
    s.key("Right");
    expect(setting(s, "Spotify device")).toBe("Spotify device ‹ automatic ›");
    s.key("Right");
    await s.idle();
    expect(calls(h!, "config.set")).toEqual([
      { key: "sources.spotify.device", value: "Work PC" },
      { key: "sources.spotify.device", value: "Old Speaker" },
      { key: "sources.spotify.device", value: "" },
      { key: "sources.spotify.device", value: "Kitchen" },
    ]);
    expect(setting(s, "Spotify device")).toBe("Spotify device ‹ Kitchen ›");
    // The offline one stays a choice after another is set.
    expect(detail(s)[2]).toBe("Options: automatic · Kitchen · Work PC · Old Speaker (offline)");

    // Turning it on refetches spotify.devices: the rows show the problem it has now.
    h!.fake.state.spotify.problem = "no Spotify device online";
    const before = calls(h!, "spotify.devices").length;
    s.key("Up");
    s.key("Up");
    s.key("Enter");
    await s.idle();
    expect(h!.fake.state.config.sources.spotify.enabled).toBe(true);
    await until(() => s.spotifySource().data?.problem === "no Spotify device online");
    expect(calls(h!, "spotify.devices").length).toBeGreaterThan(before);
    expect(setting(s, "Play from Spotify")).toBe("Play from Spotify ‹ on ›");
    expect(detail(s)[1]).toEndWith("· now: no Spotify device online");
    expect(detail(s)[1]).toContain("needs Premium");
    s.key("Down");
    s.key("Right");
    await s.idle();
    expect(calls(h!, "config.set").at(-1)).toEqual({
      key: "sources.spotify.engine",
      value: "librespot",
    });
    expect(detail(s)[1]).toContain("wv login spotify --librespot");
  });

  test("a refused value goes back", async () => {
    const s = await open("settings", {
      seed: (st: Harness["fake"]["state"]) =>
        void st.failures.set("config.set", "config.toml is read-only"),
    });
    select(s, "Reduce motion");
    s.key("Enter");
    expect(setting(s, "Reduce motion")).toBe("Reduce motion ‹ on ›");
    await s.idle();
    expect(setting(s, "Reduce motion")).toBe("Reduce motion ‹ off ›");
    expect(s.toasts.at(-1)).toMatchObject({ level: "error", text: "config.toml is read-only" });
  });

  test("Discord presence and when-paused are config keys; private mode goes through discord.set", async () => {
    const s = await open("settings");
    select(s, "Discord presence");
    s.key("Enter");
    await s.idle();
    expect(calls(h!, "config.set")).toEqual([{ key: "discord.enabled", value: false }]);
    expect(lastToast(s)).toBe("Discord presence: off");
    // The daemon follows with discord.changed: the title chip and Accounts read it.
    await until(() => s.d.discord?.state === "off");

    s.key("Down");
    expect(detail(s)[2]).toBe("Options: off · on");
    s.key("Right");
    expect(setting(s, "Discord private mode")).toBe("Discord private mode ‹ on ›");
    await s.idle();
    expect(calls(h!, "discord.set")).toEqual([{ private: true }]);
    expect(calls(h!, "config.set")).toHaveLength(1);
    expect(h!.fake.state.discord.private).toBe(true);
    expect(lastToast(s)).toBe("Discord private mode on · presence is off anyway");

    s.key("Down");
    s.key("Enter");
    await s.idle();
    expect(calls(h!, "config.set").at(-1)).toEqual({
      key: "discord.show_when_paused",
      value: true,
    });
  });

  test("a refused private mode goes back", async () => {
    const s = await open("settings", {
      seed: (st: Harness["fake"]["state"]) =>
        void st.failures.set("discord.set", "Discord presence isn't running"),
    });
    select(s, "Discord private mode");
    s.key("Enter");
    expect(setting(s, "Discord private mode")).toBe("Discord private mode ‹ on ›");
    await s.idle();
    expect(setting(s, "Discord private mode")).toBe("Discord private mode ‹ off ›");
    expect(s.toasts.at(-1)).toMatchObject({
      level: "error",
      text: "Discord presence isn't running",
    });
  });

  test("notifications and MPRIS cycle through config.set", async () => {
    const s = await open("settings");
    select(s, "Notifications");
    s.key("Right");
    s.key("Right");
    expect(setting(s, "Notifications")).toBe("Notifications ‹ off ›");
    s.key("Down");
    expect(detail(s)[1]).toContain("applies at once");
    s.key("Enter");
    await s.idle();
    expect(calls(h!, "config.set")).toEqual([
      { key: "integrations.notifications", value: "errors" },
      { key: "integrations.notifications", value: "off" },
      { key: "integrations.mpris", value: false },
    ]);
    expect(h!.fake.state.config.integrations).toMatchObject({
      notifications: "off",
      mpris: false,
    });
    expect(lastToast(s)).toBe("Media keys (MPRIS): off");
  });
});

describe("Fix match", () => {
  test("candidates, preview, refresh and pin", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.key("f");
    t = await renderFrame(s, 120, 36);
    // renderFrame waited for the candidates; the dialog opened on the loading state first.
    const frame = t.captureCharFrame();
    expect(frame).toContain("Fix match · Saltwater Lines — Lumen Harbor (3:34)");
    expect(frame).toContain(
      "0.88   Saltwater Lines                   Lumen Harbor - Topic   +1s    song  ✓ current",
    );
    expect(frame).toContain(
      "0.22   Saltwater Lines — sped up         nightcore uploads      −41s   video",
    );
    expect(frame).toContain(
      "why: title 0.97 · artist 1.00 · duration 1.00 · type +0.08 · penalties 0.00",
    );

    s.key("p");
    expect(lastToast(s)).toBe("Previewing 10 s of “Saltwater Lines”");
    s.key("r");
    await s.idle();
    expect(calls(h, "match.preview")).toEqual([{ videoId: "vid1x1", seconds: 10 }]);
    expect(calls(h, "match.candidates")).toEqual([{ trackId: 1 }, { trackId: 1, refresh: true }]);

    s.key("k");
    s.key("Enter");
    expect(s.ui.overlay).toBeNull();
    expect(lastToast(s)).toBe(
      "Pinned match for “Saltwater Lines” → Lumen Harbor (manual links are never changed automatically)",
    );
    await s.idle();
    expect(calls(h, "match.pin")).toEqual([
      { trackId: 1, service: "ytmusic", externalId: "vid1x2" },
    ]);
  });

  test("shows loading until the candidates arrive", async () => {
    h = await storeWithFake();
    t = await renderFrame(h.store, 120, 36);
    h.store.key("f");
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("loading candidates…");
  });

  test("click selects, double-click pins", async () => {
    h = await storeWithFake();
    h.store.key("f");
    t = await renderFrame(h.store, 120, 36);
    const rows = t.captureCharFrame().split("\n");
    const y = rows.findIndex((l) => l.includes("Saltwater Lines (Live)"));
    await t.mockMouse.click(30, y);
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("why: title 0.80 · artist 0.90 · duration 0.00");
    await t.mockMouse.doubleClick(30, y);
    await h.store.idle();
    expect(calls(h, "match.pin")).toEqual([
      { trackId: 1, service: "ytmusic", externalId: "vid1x3" },
    ]);
  });

  test("the playing track when another pane has focus; local-only files have nothing to match", async () => {
    h = await storeWithFake({ seed: (st) => void (st.lib.tracks[7]!.services = []) });
    const s = h.store;
    s.key("Tab"); // right pane: the playing track
    s.key("f");
    const o = s.ui.overlay;
    expect(o?.kind === "dialog" && o.dialog.title).toStartWith("Fix match · Harbor Lights at 4AM");
    s.key("Esc");
    expect(s.ui.overlay).toBeNull();

    s.key("S-Tab");
    // Liked songs: the first local track without links.
    const rows = s.rows();
    const at = rows.findIndex((r) => r.type === "track" && r.track.id === 8);
    s.cursor().cur = at;
    s.key("f");
    expect(s.ui.overlay).toBeNull();
    expect(lastToast(s)).toBe(LOCAL_ONLY_TOAST);
    await s.idle();
  });
});

test("snapshots of Downloads, Sync review and Settings at 120×36", async () => {
  for (const view of ["downloads", "sync", "settings"] as const) {
    h = await storeWithFake();
    h.store.goView({ id: view, arg: "" });
    await h.store.idle();
    t = await renderFrame(h.store, 120, 36);
    expect(trimmed(t.captureCharFrame())).toMatchSnapshot(view);
    t.renderer.destroy();
    t = undefined;
    h.close();
    h = undefined;
  }
});
