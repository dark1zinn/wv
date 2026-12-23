import { describe, expect, test } from "bun:test";
import {
  colsFor,
  dockCover,
  fitSidebar,
  geometry,
  infoMinCols,
  MAIN_MIN_COLS,
  type SideKind,
  zenGeometry,
  zenViewGeometry,
} from "../../../src/tui/layout.ts";

describe("geometry: DemoSpec §1 breakpoint table", () => {
  test.each([
    // W, H, showInfo, SW, RW, MW, iw, bodyH
    [120, 36, true, 24, 36, 60, 56, 32],
    [140, 40, true, 24, 36, 80, 76, 36],
    [100, 30, false, 22, 0, 78, 74, 26],
    [100, 30, true, 22, 30, 48, 44, 26],
    [80, 24, false, 5, 0, 75, 71, 20],
    [80, 24, true, 5, 0, 75, 71, 20],
    [64, 22, false, 0, 0, 64, 60, 18],
  ] as const)("%d×%d info=%p", (W, H, showInfo, SW, RW, MW, iw, bodyH) => {
    const g = geometry(W, H, { showInfo });
    expect({ SW: g.SW, RW: g.RW, MW: g.MW, iw: g.iw, bodyH: g.bodyH }).toEqual({
      SW,
      RW,
      MW,
      iw,
      bodyH,
    });
    expect(g.SW + g.MW + g.RW).toBe(W);
  });

  test("rows: title 0, body from 1, now-playing H-3/H-2, status H-1", () => {
    const g = geometry(120, 36, { showInfo: true });
    expect([g.titleY, g.bodyY, g.npY, g.stY, g.tmuxY]).toEqual([0, 1, 33, 35, null]);
    expect([g.ix, g.iy, g.ih]).toEqual([26, 2, 30]);
    expect([g.side, g.main, g.right]).toEqual([
      { x: 0, w: 24 },
      { x: 24, w: 60 },
      { x: 84, w: 36 },
    ]);
  });

  test("tmux reserves the last row", () => {
    const g = geometry(120, 36, { showInfo: true, tmux: true });
    expect([g.rows, g.bodyH, g.npY, g.stY, g.tmuxY]).toEqual([35, 31, 32, 34, 35]);
  });

  test("below 20 rows the title bar goes away and the body starts at row 0 (PLAN §17.1)", () => {
    const g = geometry(100, 19, { showInfo: false });
    expect([g.titleY, g.bodyY, g.bodyH, g.npY, g.stY]).toEqual([null, 0, 16, 16, 18]);
    expect(geometry(100, 20, { showInfo: false }).titleY).toBe(0);
  });

  test("width flags: compact sidebar, single pane, chips, now-playing extras", () => {
    expect(geometry(80, 24, { showInfo: false })).toMatchObject({
      compactSidebar: true,
      singlePane: false,
      allChips: false,
      wideNowPlaying: false,
    });
    expect(geometry(64, 22, { showInfo: false })).toMatchObject({
      singlePane: true,
      compactSidebar: false,
    });
    expect(geometry(90, 30, { showInfo: false })).toMatchObject({
      allChips: true,
      wideNowPlaying: false,
    });
    expect(geometry(100, 30, { showInfo: false }).wideNowPlaying).toBe(true);
  });

  test("tiny terminals never produce negative sizes", () => {
    const g = geometry(10, 3, { showInfo: true });
    expect(g.bodyH).toBeGreaterThanOrEqual(0);
    expect(g.ih).toBe(0);
    expect(g.iw).toBe(6);
  });
});

describe("colsFor: DemoSpec §3.2", () => {
  test.each([
    [56, 23, 15, 0],
    [76, 24, 16, 18],
    [74, 23, 16, 17],
    [44, 16, 10, 0],
    [71, 22, 15, 16],
    [60, 26, 16, 0],
  ])("iw %d → title %d artist %d album %d", (iw, title, artist, album) => {
    const c = colsFor(iw);
    expect({ title: c.title, artist: c.artist, album: c.album }).toEqual({ title, artist, album });
    expect(c.idx + c.mark + c.title + c.artist + c.album + c.src + c.like + c.time).toBe(iw);
  });

  test("below 36 cells the source column gives way and the columns still fill the row", () => {
    for (let iw = 26; iw < 36; iw++) {
      const c = colsFor(iw);
      expect(c.src).toBe(0);
      expect(c.idx + c.mark + c.title + c.artist + c.album + c.src + c.like + c.time).toBe(iw);
    }
    expect(colsFor(36).src).toBe(4);
  });

  test("the text columns never shrink below 10 cells together", () => {
    const c = colsFor(20);
    expect(c.title + c.artist).toBe(10);
  });
});

describe("ui.layout", () => {
  test.each([
    // layout, W, showInfo, SW, RW
    ["compact", 160, true, 5, 0],
    ["compact", 60, true, 5, 0],
    ["compact", 44, true, 0, 0],
    ["wide", 100, true, 24, 36],
    ["wide", 94, true, 24, 30],
    ["wide", 93, true, 24, 0],
    ["wide", 70, false, 24, 0],
    ["wide", 63, true, 0, 0],
    ["auto", 100, true, 22, 30],
  ] as const)("%s at %d cols, info %p: sidebar %d, info %d", (layout, W, showInfo, SW, RW) => {
    const g = geometry(W, 30, { showInfo, layout });
    expect({ SW: g.SW, RW: g.RW }).toEqual({ SW, RW });
    expect(g.SW + g.MW + g.RW).toBe(W);
    // The main pane keeps its minimum whenever a side pane shows.
    if (g.SW + g.RW > 0) expect(g.MW).toBeGreaterThanOrEqual(MAIN_MIN_COLS);
  });

  test("the info pane needs 90 columns in auto, 94 in wide, and never shows in compact", () => {
    expect(infoMinCols("auto")).toBe(90);
    expect(geometry(infoMinCols("wide"), 30, { showInfo: true, layout: "wide" }).RW).toBe(30);
    expect(infoMinCols("compact")).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("fitSidebar", () => {
  // The demo's sidebar: Search, LIBRARY, 4 library views, PLAYLISTS, 7 playlists, separator, 5 fixed entries.
  const kinds: SideKind[] = [
    "entry",
    "header",
    "entry",
    "entry",
    "entry",
    "entry",
    "header",
    ...Array<SideKind>(7).fill("playlist"),
    "sep",
    "entry",
    "entry",
    "entry",
    "entry",
    "entry",
  ];
  const SETTINGS = kinds.length - 1;

  test("80×24 shows Settings in the compact sidebar (demo defect §12.1 fixed)", () => {
    const g = geometry(80, 24, { showInfo: false });
    const shown = fitSidebar(kinds, g.sideRows, { compact: g.compactSidebar, selected: 0 });
    expect(shown.length).toBeLessThanOrEqual(g.sideRows);
    expect(shown).toContain(SETTINGS);
    expect(shown.filter((i) => kinds[i] === "playlist")).toHaveLength(7);
    expect(shown).not.toContain(kinds.indexOf("sep"));
  });

  test("everything fits at 120×36", () => {
    const g = geometry(120, 36, { showInfo: true });
    expect(fitSidebar(kinds, g.sideRows, { compact: false, selected: 0 })).toEqual(
      kinds.map((_, i) => i),
    );
  });

  test("short screens scroll the playlists and keep the selected one and the fixed entries", () => {
    const selected = 13; // The last playlist.
    const shown = fitSidebar(kinds, 12, { compact: false, selected });
    expect(shown).toHaveLength(12);
    expect(shown).toContain(selected);
    for (const i of [0, 2, 3, 4, 5, 15, 16, 17, 18, 19]) expect(shown).toContain(i);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
  });

  test("a selected header is kept", () => {
    const shown = fitSidebar(kinds, 16, { compact: true, selected: 6 });
    expect(shown).toContain(6);
    expect(shown).toContain(SETTINGS);
  });

  test("when even fixed entries don't fit the list is cut at the end", () => {
    expect(fitSidebar(kinds, 3, { compact: true, selected: 0 })).toEqual([0, 2, 3]);
    expect(fitSidebar(kinds, 0, { compact: true, selected: 0 })).toEqual([]);
  });
});

describe("Zen", () => {
  const base = { cellRatio: 2, lines: 3, lyricsFocus: false, cover: true };

  test("the stage at 120×36", () => {
    expect(zenGeometry(120, 36, base)).toEqual({
      mode: "centered",
      cx: 60,
      room: 120,
      cover: { x: 42, y: 4, w: 36, h: 18 },
      titleY: 23,
      textX: 24,
      textW: 72,
      lyricsY: 26,
      lines: 3,
      transportY: 30,
      togglesY: 32,
    });
  });

  test("a panel takes its width: the stage slides aside", () => {
    const open = zenGeometry(120, 36, { ...base, drawer: 1 });
    expect([open.cx, open.room, open.cover!.x]).toEqual([74, 92, 56]);
    const half = zenGeometry(120, 36, { ...base, upNext: 0.5 });
    expect([half.cx, half.room]).toEqual([51, 102]);
  });

  test("lyrics beside the cover need 70×22; smaller screens keep one column", () => {
    const focus = { ...base, lyricsFocus: true };
    expect(zenGeometry(120, 36, focus)).toMatchObject({ mode: "beside", lines: 9, textW: 52 });
    expect(zenGeometry(70, 22, focus).mode).toBe("beside");
    expect(zenGeometry(69, 22, focus).mode).toBe("centered");
    expect(zenGeometry(70, 21, focus).mode).toBe("centered");
  });

  test("cells that aren't twice as tall as wide keep the cover square", () => {
    const { cover } = zenGeometry(120, 36, { ...base, cellRatio: 2.25 });
    expect(cover!.w).toBe(Math.round(cover!.h * 2.25));
  });

  test("at every size the parts are in order, on screen and clear of the hint row", () => {
    const bad: string[] = [];
    for (let W = 30; W <= 200; W += 5)
      for (let H = 10; H <= 60; H++)
        for (const lines of [0, 1, 3, 5])
          for (const lyricsFocus of [false, true])
            for (const cover of [false, true]) {
              const g = zenGeometry(W, H, { cellRatio: 2, lines, lyricsFocus, cover });
              const c = g.cover;
              const ok =
                g.titleY >= 1 &&
                (g.mode === "beside" || !c || c.y + c.h < g.titleY) &&
                (!c || (c.h >= 5 && c.x >= 0 && c.x + c.w <= W)) &&
                g.lyricsY > g.titleY + 1 &&
                g.lyricsY + g.lines <= g.transportY &&
                g.transportY < H - 1;
              if (!ok) bad.push(`${W}×${H} ${JSON.stringify({ lines, lyricsFocus, cover, g })}`);
            }
    expect(bad).toEqual([]);
  });

  test("a view keeps clear of the dock and the drawer", () => {
    const g = zenViewGeometry(120, 36, 28);
    expect(g).toMatchObject({ ix: 31, iw: 86, iy: 3, ih: 27, npY: 32, singlePane: false });
    expect(dockCover(36, 2, 28)).toEqual({ x: 30, y: 33, w: 6, h: 3 });
  });
});
