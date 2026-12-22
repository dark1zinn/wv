import { afterEach, describe, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import type { LyricsView } from "../../../src/ipc/protocol.ts";
import { hslHex } from "../../../src/tui/components/right.ts";
import { runCommand } from "../../../src/tui/store/input.ts";
import { paletteCommands } from "../../../src/tui/store/palette.ts";
import { builtinTheme } from "../../../src/tui/theme/themes.ts";
import { albumGlyphColor } from "../../../src/tui/views/albums.ts";
import { syncedRow } from "../../../src/tui/views/lyrics.ts";
import { syncText } from "../../../src/tui/views/playlists.ts";
import type { Row, Seg } from "../../../src/tui/views/types.ts";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";

/** Albums, artists, local files, playlists and lyrics against the fake library (DemoSpec §3.3, §3.4, §3.10). */

let h: Harness | undefined;
let t: TestRendererSetup | undefined;
afterEach(() => {
  t?.renderer.destroy();
  t = undefined;
  h?.close();
  h = undefined;
});

const segText = (r: Row) => (r.type === "item" ? r.segs.map((s: Seg) => s.text).join("|") : "");
const trackTitles = (rows: Row[]) =>
  rows.flatMap((r) => (r.type === "track" ? [r.track.title] : []));
const lastCall = (hh: Harness, method: string) =>
  hh.fake.calls.filter((c) => c.method === method).at(-1)?.params;

async function open(hh: Harness, id: Parameters<Harness["store"]["goView"]>[0]["id"], arg = "") {
  hh.store.goView({ id, arg });
  await hh.store.idle();
  return hh.store;
}

describe("albums", () => {
  test("list rows, foot, and the glyph colour per album (text colour in mono)", async () => {
    h = await storeWithFake();
    const s = await open(h, "albums");
    const rows = s.rows();
    expect(rows).toHaveLength(8);
    expect(segText(rows[0]!)).toBe("▣ |Tidal Memory|Lumen Harbor · 2024 · 6 tracks");
    expect(s.view().foot!(s.ctx())).toBe("8 albums");
    // The demo's hue order: album 1 is 195°, album 2 28°; lighter on a dark theme, the demo's on a light one.
    expect(albumGlyphColor(s, 1)).toBe(hslHex(195, 0.55, 0.62));
    s.theme = builtinTheme("wave-light");
    expect(albumGlyphColor(s, 1)).toBe(hslHex(195, 0.55, 0.38));
    expect(albumGlyphColor(s, 2)).not.toBe(albumGlyphColor(s, 1));
    s.theme = builtinTheme("mono");
    expect(albumGlyphColor(s, 1)).toBe("text");
  });

  test("Enter opens the album; Enter on a track plays in the album's context", async () => {
    h = await storeWithFake();
    const s = await open(h, "albums");
    s.key("Down");
    s.key("Enter");
    await s.idle();
    expect(s.ui.view).toEqual({ id: "album", arg: "2" });
    const ctx = s.ctx();
    expect(s.view().title(ctx)).toBe("Paper Satellites — Static Orchard (2022)");
    expect(s.view().crumb(ctx)).toEqual(["Albums", "Paper Satellites"]);
    expect(s.view().foot!(ctx)).toBe("5 tracks · 19 min");
    expect(trackTitles(s.rows())).toEqual([
      "Paper Satellites",
      "Orbit of Small Things",
      "Radio Bloom",
      "Cathode Garden",
      "Static Orchard",
    ]);
    s.key("Down");
    s.key("Down");
    s.key("Enter");
    await s.idle();
    expect(lastCall(h, "player.play")).toEqual({ target: { kind: "album", id: 2 }, startIndex: 2 });
    expect(h.fake.state.status).toBe("playing");
    expect(s.toasts.at(-1)?.text).toBe("Playing from Albums › Paper Satellites");
  });

  test("an album opened directly (from search) titles itself from its tracks", async () => {
    h = await storeWithFake();
    const s = await open(h, "album", "5");
    expect(s.view().title(s.ctx())).toBe("Neon Monsoon — Kenji Arashi (2021)");
  });
});

describe("artists", () => {
  test("rows by name; Enter opens the artist, whose tracks play in its context", async () => {
    h = await storeWithFake();
    const s = await open(h, "artists");
    expect(segText(s.rows()[0]!)).toBe("◎ |Dust & Daylight|5 tracks");
    expect(s.view().foot!(s.ctx())).toBe("8 artists");
    s.key("Enter");
    await s.idle();
    expect(s.ui.view).toEqual({ id: "artist", arg: "8" });
    expect(s.view().title(s.ctx())).toBe("Dust & Daylight");
    expect(s.view().crumb(s.ctx())).toEqual(["Artists", "Dust & Daylight"]);
    expect(s.view().foot!(s.ctx())).toBe("5 tracks");
    s.key("Down");
    s.key("Enter");
    await s.idle();
    expect(lastCall(h, "player.play")).toEqual({
      target: { kind: "artist", id: 8 },
      startIndex: 1,
    });
  });
});

describe("local files", () => {
  test("tracks with a file; Enter plays the list from the row", async () => {
    h = await storeWithFake();
    const s = await open(h, "local");
    const local = h.fake.state.lib.tracks.filter((x) => x.local);
    expect(trackTitles(s.rows())).toEqual(local.map((x) => x.title));
    expect(s.view().foot!(s.ctx())).toBe(`${local.length} files in ~/Music`);
    s.key("Down");
    s.key("Enter");
    await s.idle();
    expect(lastCall(h, "player.play")).toEqual({
      trackIds: local.map((x) => x.id),
      startIndex: 1,
    });
  });
});

describe("playlists", () => {
  test("groups first-class with mode, the other account playlists, and the foot", async () => {
    h = await storeWithFake();
    const s = await open(h, "playlists");
    expect(s.rows().map(segText)).toEqual([
      "[S+Y]|Night Drive| 14 tracks · mirror|✓ synced 3 min ago",
      "[S]|Focus Flow| 12 tracks|✓ synced 3 min ago",
      "[S+Y]|Rainy Sundays| 12 tracks · view|✓ synced 3 min ago",
      "[Y]|Gym Mix| 16 tracks|⚠ 1 issue",
      "[S]|Road Trip 2026| 18 tracks|⚠ 1 issue",
      "[Y]|Discover Mix| 20 tracks|✓ synced 3 min ago",
    ]);
    expect(s.view().foot!(s.ctx())).toBe(
      "S = Spotify · Y = YT Music · L = local · S+Y = linked group",
    );
  });

  test("sync text: issues, a dry run's pending changes until the next sync, never synced", async () => {
    // Night Drive's YouTube copy misses two tracks: the dry run plans to add them there.
    h = await storeWithFake({
      seed: (st) => {
        const yt = st.lib.playlists.find((p) => p.view.id === 2)!;
        const missing = yt.trackIds.filter((id) =>
          st.lib.tracks[id - 1]!.services.includes("ytmusic"),
        );
        yt.trackIds = yt.trackIds.filter((id) => !missing.slice(0, 2).includes(id));
      },
    });
    const s = h.store;
    const night = () => ({ group: s.d.groups.find((g) => g.id === 1)! });
    expect(syncText(s, night())).toEqual({ text: "✓ synced 3 min ago", fg: "ok" });
    runCommand(
      s,
      paletteCommands(s).find((c) => c.label === "Sync now (dry run)"),
    );
    await s.idle();
    expect(syncText(s, night())).toEqual({ text: "↻ 2 changes pending", fg: "accent2" });
    // A sync moved the group's base: the dry run's numbers are stale.
    s.d.groups.find((g) => g.id === 1)!.baseAt = h.clock.t - 1000;
    expect(syncText(s, night())).toEqual({ text: "✓ synced just now", fg: "ok" });

    const focus = s.d.playlists.find((p) => p.id === 3)!;
    expect(syncText(s, { playlist: { ...focus, issues: 3 } })).toEqual({
      text: "⚠ 3 issues",
      fg: "warn",
    });
    expect(syncText(s, { playlist: { ...focus, syncedAt: null } })).toEqual({
      text: "not synced yet",
      fg: "text_dim",
    });
    expect(syncText(s, { playlist: { ...focus, syncedAt: h.clock.t - 2 * 86_400_000 } }).text).toBe(
      "✓ synced 2 d ago",
    );
  });

  test("a linked group shows its members' union and plays the group", async () => {
    h = await storeWithFake();
    const s = await open(h, "playlists");
    s.key("Enter");
    await s.idle();
    expect(s.ui.view).toEqual({ id: "playlist", arg: "g1" });
    expect(lastCall(h, "playlists.get")).toEqual({ groupId: 1, offset: 0, limit: 200 });
    const ctx = s.ctx();
    expect(s.view().title(ctx)).toBe("Night Drive");
    expect(s.view().sub!(ctx)).toBe("[S+Y] mirror · ✓ synced 3 min ago");
    expect(s.view().crumb(ctx)).toEqual(["Playlists", "Night Drive"]);
    expect(s.view().foot!(ctx)).toBe("14 tracks · 58 min");
    expect(s.rows()).toHaveLength(14);
    s.key("Down");
    s.key("Enter");
    await s.idle();
    expect(lastCall(h, "player.play")).toEqual({ target: { group: 1 }, startIndex: 1 });
  });

  test("an account playlist pages through playlists.get {id}", async () => {
    h = await storeWithFake();
    const s = await open(h, "playlist", "6");
    expect(lastCall(h, "playlists.get")).toEqual({ id: 6, offset: 0, limit: 200 });
    expect(s.view().sub!(s.ctx())).toBe("[Y] · ⚠ 1 issue");
    expect(s.rows()).toHaveLength(16);
    s.key("Enter");
    await s.idle();
    expect(lastCall(h, "player.play")).toEqual({ target: { playlist: 6 }, startIndex: 0 });
  });
});

describe("lyrics", () => {
  const l: LyricsView = {
    trackId: 1,
    lines: ["a", "b", "c", "d", "e", "f", "g"].map((text, i) => ({ atMs: i * 1000, text })),
    plain: null,
    instrumental: false,
    source: "lrclib",
    offsetMs: 0,
  };
  const window = (cur: number) =>
    Array.from({ length: 9 }, (_, i) => syncedRow(l, cur, i, 4)).map((r) =>
      r ? `${r.text}:${r.fg}` : null,
    );

  test("the current line sits in the middle; ±2 in text colour, the rest dim, nothing past the ends", () => {
    expect(window(0)).toEqual([
      null,
      null,
      null,
      null,
      "› a:accent",
      "  b:text",
      "  c:text",
      "  d:text_dim",
      "  e:text_dim",
    ]);
    expect(window(6)).toEqual([
      "  c:text_dim",
      "  d:text_dim",
      "  e:text",
      "  f:text",
      "› g:accent",
      null,
      null,
      null,
      null,
    ]);
    // Before the first timestamp nothing is current (the demo's line-0 quirk isn't copied).
    expect(window(-1)[4]).toBeNull();
    expect(window(-1)[5]).toBe("  a:text");
  });

  test("full screen: header with the offset, centred current line, palette offset commands", async () => {
    h = await storeWithFake();
    t = await renderFrame(h.store, 120, 36);
    const s = h.store;
    s.key("l");
    await t.renderOnce();
    let frame = t.captureCharFrame();
    expect(s.ui.view.id).toBe("lyrics");
    expect(frame).toContain("Harbor Lights at 4AM — Lumen Harbor");
    expect(frame).toContain("synced lyrics · LRCLIB · offset +0 ms");
    expect(frame).toContain("synced via LRCLIB · [ ] seek");
    const lines = frame.split("\n");
    const cur = lines.findIndex((x) => x.includes("› I kept your number"));
    // Content starts at row 2; the middle row is 2 + 2 + floor((32 − 2 − 2) / 2) = 18.
    expect(cur).toBe(18);

    runCommand(
      s,
      paletteCommands(s).find((c) => c.label === "Lyrics offset +250 ms"),
    );
    await s.idle();
    await t.renderOnce();
    frame = t.captureCharFrame();
    expect(frame).toContain("offset +250 ms");
    expect(lastCall(h, "lyrics.offset")).toEqual({ trackId: 2, ms: 250 });
    // The right pane's ↑/↓ go through the same store call.
    s.ui.focus = "right";
    s.key("Down");
    s.key("Down");
    await s.idle();
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("offset −250 ms");
  });

  test("instrumental, plain, none and nothing playing", async () => {
    h = await storeWithFake();
    t = await renderFrame(h.store, 120, 36);
    const s = h.store;
    s.goView({ id: "lyrics", arg: "" });
    const track = s.d.player!.track!;
    const show = async (patch: Partial<LyricsView>) => {
      s.d.lyrics = { ...l, trackId: track.id, lines: null, ...patch };
      s.touch();
      await t!.renderOnce();
      return t!.captureCharFrame();
    };
    expect(await show({ instrumental: true })).toContain("♪ instrumental ♪");
    const plain = await show({ plain: "first verse\nsecond verse" });
    expect(plain).toContain("lyrics · LRCLIB");
    expect(plain).toMatch(/┃\s{20,}first verse\s{20,}┃/);
    expect(plain).toContain("via LRCLIB");
    expect(plain).not.toContain("[ ] seek");
    expect(await show({ source: null })).toContain("No lyrics found");

    h.fake.state.index = -1;
    h.fake.state.status = "stopped";
    await s.refetchNow("player");
    await t.renderOnce();
    expect(t.captureCharFrame()).toContain("Nothing playing");
  });
});
