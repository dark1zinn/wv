import { afterEach, describe, expect, test } from "bun:test";
import {
  drawNowPlaying,
  drawSidebar,
  drawStatus,
  drawTitleBar,
} from "../../../src/tui/components/frame.ts";
import { Canvas, type Rect } from "../../../src/tui/components/canvas.ts";
import { drawMain } from "../../../src/tui/components/main.ts";
import {
  drawDialog,
  drawHelp,
  drawPalette,
  drawToasts,
  drawWhichKey,
} from "../../../src/tui/components/overlays.ts";
import { drawRight } from "../../../src/tui/components/right.ts";
import { ACTIONS } from "../../../src/tui/keymap/actions.ts";
import { resolveTable } from "../../../src/tui/keymap/tables.ts";
import type { ActionId, KeymapName } from "../../../src/tui/keymap/types.ts";
import type { LayoutMode } from "../../../src/tui/layout.ts";
import type { Store } from "../../../src/tui/store/index.ts";
import { messagesDialog, paletteCommands } from "../../../src/tui/store/palette.ts";
import { GLYPHS, type IconSet } from "../../../src/tui/theme/glyphs.ts";
import { builtinTheme } from "../../../src/tui/theme/themes.ts";
import type { TrackRow, ViewId } from "../../../src/tui/views/types.ts";
import { type Harness, storeWithFake } from "./helpers.tsx";
import { Recorder, record } from "./paint.ts";

/** PLAN §17.5 beyond contrast: never colour-only, keyboard and palette reach, motion, small screens. */

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

const frameOf = (s: Store): string => record(s).frame();

describe("never colour-only: each state changes the characters on screen (mono theme)", () => {
  /** States as [name, set A, set B]: the frames of A and B must differ in characters, not only in colour. */
  const STATES: [string, (s: Store) => void, (s: Store) => void][] = [
    [
      "playing / paused",
      (s) => s.setPlayer({ ...s.d.player!, status: "playing" }),
      (s) => s.setPlayer({ ...s.d.player!, status: "paused" }),
    ],
    ["focused pane", (s) => void (s.ui.focus = "main"), (s) => void (s.ui.focus = "side")],
    ["cursor row", (s) => void (s.cursor().cur = 0), (s) => void (s.cursor().cur = 1)],
    [
      "selection range",
      (s) => void (s.cursor().anchor = null),
      (s) => void (s.cursor().anchor = 3),
    ],
    [
      "low confidence",
      (s) => setTrack(s, { confidence: 0.95, local: false }),
      (s) => setTrack(s, { confidence: 0.4, local: false }),
    ],
    ["downloaded", (s) => setTrack(s, { local: false }), (s) => setTrack(s, { local: true })],
    [
      "liked",
      (s) => s.patchLiked([firstTrack(s).id], () => []),
      (s) => s.patchLiked([firstTrack(s).id], () => ["spotify"]),
    ],
    ["info / warning toast", (s) => s.toast("Saved"), (s) => s.toast("Saved", "warn")],
    ["warning / error toast", (s) => s.toast("Saved", "warn"), (s) => s.toast("Saved", "error")],
    [
      "connected / needs login",
      (s) => setProviders(s, "ok"),
      (s) => setProviders(s, "needs-login"),
    ],
    [
      "Discord connected / private",
      (s) =>
        void (s.d.discord = { enabled: true, private: false, state: "connected", activity: null }),
      (s) =>
        void (s.d.discord = { enabled: true, private: true, state: "private", activity: null }),
    ],
    [
      "online / offline",
      (s) => void (s.d.network = { online: true }),
      (s) => void (s.d.network = { online: false }),
    ],
    [
      "sync changes pending",
      (s) => {
        s.goView({ id: "playlists", arg: "" });
        s.syncPending.clear();
      },
      (s) => {
        s.goView({ id: "playlists", arg: "" });
        const g = s.d.groups[0]!;
        s.syncPending.set(g.id, { changes: 2, baseAt: g.baseAt });
      },
    ],
    [
      "message levels",
      (s) => {
        s.messages.splice(0, s.messages.length, { at: 0, level: "info", text: "Saved" });
        s.openDialog(messagesDialog());
      },
      (s) => {
        s.messages.splice(0, s.messages.length, { at: 0, level: "error", text: "Saved" });
        s.openDialog(messagesDialog());
      },
    ],
  ];

  function firstTrack(s: Store) {
    return (s.rows().find((r) => r.type === "track") as TrackRow).track;
  }
  function setTrack(s: Store, patch: { confidence?: number; local?: boolean }) {
    Object.assign(firstTrack(s), patch);
    s.invalidate();
  }
  function setProviders(s: Store, state: "ok" | "needs-login") {
    for (const p of s.d.providers) p.state = state;
  }

  for (const icons of ["nerd", "unicode", "ascii"] as const satisfies IconSet[])
    test(`${icons} icons`, async () => {
      h = await storeWithFake({ width: 120, height: 36 });
      const s = h.store;
      s.theme = builtinTheme("mono");
      s.glyphs = GLYPHS[icons];
      const same: string[] = [];
      for (const [name, a, b] of STATES) {
        s.goView({ id: "liked", arg: "" });
        await s.idle();
        s.toasts = [];
        a(s);
        const fa = frameOf(s);
        s.closeOverlay();
        s.toasts = [];
        b(s);
        const fb = frameOf(s);
        s.closeOverlay();
        if (fa === fb) same.push(name);
      }
      expect(same).toEqual([]);
    });
});

describe("every action is reachable from the keyboard and from the palette", () => {
  /**
   * Selection and paging models differ per keymap (PLAN §17.4): these actions exist only in the keymaps listed; the
   * others reach the same thing their own way (Shift-↑/↓, `V`, `x`; PgUp/PgDn) and through the palette.
   */
  const KEYMAP_ONLY: Partial<Record<ActionId, KeymapName[]>> = {
    extendUp: ["default"],
    extendDown: ["default"],
    visual: ["vim"],
    extendLine: ["helix"],
    selectAll: ["helix"],
    collapse: ["helix"],
    selectMode: ["helix"],
    halfUp: ["vim", "helix"],
    halfDown: ["vim", "helix"],
    pasteBefore: ["vim", "helix"],
  };
  /** Same action under another name (`view:lyrics` runs `lyrics`). */
  const ALIAS: Partial<Record<ActionId, ActionId>> = { "view:lyrics": "lyrics" };
  /**
   * Keys only: they move the cursor, focus or selection from where it is, or drive the palette itself. The palette
   * covers the list while it is open, so from there they would have nothing to act on.
   */
  const KEYS_ONLY: ActionId[] = [
    "palette",
    "cancel",
    "focusNext",
    "focusPrev",
    "focusLeft",
    "focusRight",
    "up",
    "down",
    "pageUp",
    "pageDown",
    "halfUp",
    "halfDown",
    "top",
    "bottom",
    "extendUp",
    "extendDown",
    "extendLine",
    "collapse",
    "searchNext",
    "searchPrev",
  ];
  const ALL = Object.keys(ACTIONS) as ActionId[];

  test.each(["default", "vim", "helix"] as const)("%s: every action has a key", (name) => {
    const t = resolveTable(name);
    const bound = new Set([...t.normal, ...t.visual].map((b) => b.action));
    const missing = ALL.filter((a) => {
      const only = KEYMAP_ONLY[a];
      if (only && !only.includes(name)) return false;
      return !bound.has(ALIAS[a] ?? a);
    });
    expect(missing).toEqual([]);
    // The exceptions are real: each keymap-only action is bound where it is listed.
    for (const [a, names] of Object.entries(KEYMAP_ONLY))
      if (names.includes(name)) expect(bound.has(a as ActionId)).toBe(true);
  });

  test("every action but cursor and pane motion has a palette entry", async () => {
    h = await storeWithFake();
    const cmds = paletteCommands(h.store);
    const missing = ALL.filter(
      (a) =>
        !KEYS_ONLY.includes(a) &&
        !cmds.some((c) => c.action === (ALIAS[a] ?? a) || c.label === ACTIONS[a].palette),
    );
    expect(missing).toEqual([]);
    expect(new Set(cmds.map((c) => c.label)).size).toBe(cmds.length);
  });

  test("a palette entry runs its action", async () => {
    h = await storeWithFake();
    const s = h.store;
    s.run("palette");
    for (const ch of "volume up") s.key(ch === " " ? "Space" : ch);
    s.key("Enter");
    await s.idle();
    expect(h.fake.state.volume).toBe(75);
  });
});

describe("reduce_motion", () => {
  /** The now-playing title row of a frame. */
  const titleRow = (s: Store) => frameOf(s).split("\n")[s.geo().npY]!;

  test.each([false, true])(
    "reduce_motion %p: the title scrolls only without it",
    async (reduce) => {
      h = await storeWithFake({
        width: 60,
        height: 20,
        seed: (st) => {
          st.status = "playing";
          st.config.ui.reduce_motion = reduce;
        },
      });
      const s = h.store;
      const before = titleRow(s);
      h.clock.advance(1500);
      expect(titleRow(s) === before).toBe(reduce);
    },
  );

  test("the progress bar steps once a second", async () => {
    h = await storeWithFake({
      width: 120,
      height: 36,
      seed: (st) => {
        st.status = "playing";
        st.config.ui.reduce_motion = true;
      },
    });
    const s = h.store;
    const p = s.d.player!;
    // A 10 s track: one second is 10% of the bar, so smooth progress would move the knob within the second.
    s.setPlayer({ ...p, positionMs: 0, durationMs: 10_000, sampledAt: h.clock.t });
    const bar = () => frameOf(s).split("\n")[s.geo().npY + 1]!;
    const at0 = bar();
    h.clock.advance(900);
    expect(bar()).toBe(at0);
    h.clock.advance(200);
    expect(bar()).not.toBe(at0);
  });
});

describe("small screens", () => {
  const SIZES = [
    [120, 36],
    [100, 30],
    [80, 24],
    [64, 22],
    [60, 20],
    [40, 15],
    [30, 10],
  ] as const;
  const VIEWS: ViewId[] = [
    "liked",
    "search",
    "playlists",
    "queue",
    "downloads",
    "accounts",
    "settings",
  ];

  /** Paint region by region, each confined to the cells it owns; overlays may go anywhere on screen. */
  function strays(s: Store): string[] {
    const g = s.geo();
    const rec = new Recorder(s.W, s.H);
    rec.marks = new Set(Object.values(s.glyphs));
    const c = new Canvas(rec, s.theme, s.W, s.H);
    c.fill(0, 0, s.W, s.H, "bg");
    const body = (x: number, w: number): Rect[] => [{ x, y: g.bodyY, w, h: g.bodyH }];
    const regions: [string, Rect[], (c: Canvas, s: Store) => void][] = [
      ["title", g.titleY === null ? [] : [{ x: 0, y: g.titleY, w: g.W, h: 1 }], drawTitleBar],
      ["sidebar", body(g.side.x, g.side.w), drawSidebar],
      ["main", body(g.main.x, g.main.w), drawMain],
      ["right", body(g.right.x, g.right.w), drawRight],
      ["now playing", [{ x: 0, y: g.npY, w: g.W, h: 2 }], drawNowPlaying],
      ["mode line", [{ x: 0, y: g.stY, w: g.W, h: 1 }], drawStatus],
    ];
    for (const [name, rects, draw] of regions) {
      rec.region = { name, rects };
      draw(c, s);
    }
    rec.region = null;
    for (const draw of [drawWhichKey, drawToasts, drawHelp, drawDialog, drawPalette]) draw(c, s);
    // One line per draw call that strays (its first stray cell).
    const seen = new Set<string>();
    return rec.strays.flatMap((x) => {
      const line = `${s.W}×${s.H} ${s.ui.view.id}: ${x.region} drew “${x.text}” at row ${x.y}`;
      if (seen.has(line)) return [];
      seen.add(line);
      return [`${line}, column ${x.x}`];
    });
  }

  for (const layout of ["auto", "compact", "wide"] as const satisfies LayoutMode[])
    test(`${layout} layout: no region draws outside its area at any size`, async () => {
      h = await storeWithFake({ seed: (st) => void (st.config.ui.layout = layout) });
      const s = h.store;
      s.d.network = { online: false };
      const out: string[] = [];
      for (const [W, H] of SIZES) {
        s.resize(W, H);
        s.ui.showInfo = true;
        for (const id of VIEWS) {
          s.goView({ id, arg: "" });
          await s.idle();
          out.push(...strays(s));
        }
        s.toast("A long warning that wraps onto a second line of the toast box", "warn");
        s.run("palette");
        out.push(...strays(s));
        s.closeOverlay();
        s.run("help");
        out.push(...strays(s));
        s.closeOverlay();
        s.toasts = [];
      }
      expect(out).toEqual([]);
    });

  test("the palette fits a short screen and still lists commands", async () => {
    h = await storeWithFake({ width: 40, height: 12 });
    const s = h.store;
    s.run("palette");
    const lines = frameOf(s).split("\n");
    expect(lines.findIndex((l) => l.includes("Command palette"))).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex((l) => l.includes("┗"))).toBeLessThan(11);
    expect(lines.join("\n")).toContain("Play / pause");
  });

  test.each([
    [29, 24],
    [80, 9],
    [20, 8],
    [10, 3],
  ])("%d×%d says the terminal is too small and how big it must be", async (W, H) => {
    h = await storeWithFake({ width: W, height: H });
    const s = h.store;
    s.run("palette");
    const frame = frameOf(s);
    expect(frame.replace(/\s+/g, " ")).toContain(W >= 20 ? "Terminal too small" : "Terminal");
    if (W >= 20) expect(frame).toContain(`${W}×${H}, needs 30×10`);
    s.key("Esc");
    s.key("q");
    expect(h.exits).toHaveLength(1);
  });
});
