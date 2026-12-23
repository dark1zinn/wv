import type { TrackInfo } from "../../ipc/protocol.ts";
import type { ActionId, Key } from "../keymap/index.ts";
import { drawerWidth, type Geometry, zenViewGeometry } from "../layout.ts";
import type { Theme } from "../theme/themes.ts";
import { mixPalette, type ZenPalette, zenPalette, zenTokens } from "../theme/zen.ts";
import { fuzzyHas } from "../text.ts";
import { type QueueRowData, moveInQueue, playQueued, removeQueued } from "../views/queue.ts";
import { type ViewRef, viewKey } from "../views/types.ts";
import { keyFor, runShared } from "./actions.ts";
import { type SideEntry, type Store, sidebarEntries, sideSelectable } from "./index.ts";
import { Tweens } from "./tween.ts";

/**
 * Zen: the second layout of the same TUI. The stage shows what plays; the library is a drawer on its left, what plays
 * next a panel on its right, and a view opens over a docked player. This is its state, its navigation and its clock;
 * `components/zen.ts` paints it. Which part has the keys follows from `store.ui.focus`, so views, selections and
 * actions work as in the classic layout: `side` is the drawer, `main` the view, `right` the stage or the panel.
 */

export type ZenFocus = "stage" | "drawer" | "upnext" | "browse";

/** The stage's controls in Tab order. */
export const CONTROLS = [
  "play",
  "prev",
  "next",
  "like",
  "shuffle",
  "repeat",
  "lyrics",
  "upnext",
  "details",
] as const;
export type Control = (typeof CONTROLS)[number];

/** ms per transition. */
const PANEL_MS = 220;
const DOCK_MS = 420;
const LYRIC_MS = 320;
const WIPE_MS = 450;
const PALETTE_MS = 900;
const HIDE_MS = 600;
const WAKE_MS = 160;
/** Repaint interval while something moves; slower over SSH. */
const FRAME_MS = 33;
const SSH_FRAME_MS = 66;
/** The background changes every row: over SSH, or when frames are slow, it changes in this many steps. */
const PALETTE_STEPS = 4;
/** A frame that takes this long to paint is slow. */
const SLOW_PAINT_MS = 16;
/** A new cover that takes longer than this to load stops waiting: the track changes without it. */
const COVER_WAIT_MS = 3000;

/** 0–1 each: how open the panels are, stage (0) to view (1), handles and hints shown, and the running changes. */
type Moving = "drawer" | "upnext" | "dock" | "chrome" | "lyric" | "wipe" | "palette";

/** One line of the drawer. `classic` leaves Zen. */
export type DrawerItem = SideEntry | { kind: "classic"; label: string; icon: string };

/** Derived colours of the current frame. */
export interface ZenLook {
  palette: ZenPalette;
  theme: Theme;
}

export interface UpNextItem {
  track: TrackInfo;
  data: QueueRowData;
}

export class Zen {
  on: boolean;
  scene: "stage" | "browse" = "stage";
  /** Cursors of the drawer (an index into `drawerItems`) and of the up-next panel. */
  drawerIdx = 0;
  upIdx = 0;
  /** First visible line of each panel. */
  drawerTop = 0;
  upTop = 0;
  /** `/` in the drawer: only what matches shows. */
  drawerFilter = "";
  /** The control Tab is on. */
  control: Control | null = null;
  lyricsFocus = false;
  details = false;
  /** The mouse target under the pointer (`Hit.id`) and its column. */
  hover: { id: string; x: number } | null = null;
  readonly tweens: Tweens<Moving>;
  readonly frameMs: number;
  /** The cover on screen, and the one a wipe is replacing. */
  cover: TrackInfo | null = null;
  oldCover: TrackInfo | null = null;
  /** Current lyrics line (-1: before the first). */
  line = -1;
  readonly #s: Store;
  readonly #ssh: boolean;
  #slow = false;
  #lyricTrack: number | null = null;
  #waitingSince: number | null = null;
  #from: ZenPalette | null = null;
  #to: ZenPalette | null = null;
  #toKey = "";
  #look: { key: string; look: ZenLook } | null = null;
  #lastInput = 0;
  #idleTimer: (() => void) | null = null;

  constructor(s: Store) {
    this.#s = s;
    this.on = s.config.ui.mode === "zen";
    const env = s.deps.env ?? {};
    this.#ssh = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
    this.frameMs = this.#ssh ? SSH_FRAME_MS : FRAME_MS;
    this.tweens = new Tweens(
      () => s.now(),
      () => s.config.ui.reduce_motion,
    );
    this.tweens.set("chrome", 1);
  }

  get focus(): ZenFocus {
    const { focus } = this.#s.ui;
    if (focus === "side") return "drawer";
    if (focus === "main") return "browse";
    return this.upNextOpen ? "upnext" : "stage";
  }

  get drawerOpen(): boolean {
    return this.tweens.target("drawer") === 1;
  }

  get upNextOpen(): boolean {
    return this.tweens.target("upnext") === 1;
  }

  /** Something other than the colours is on its way. */
  get moving(): boolean {
    return (["drawer", "upnext", "dock", "wipe"] as const).some((k) => this.tweens.moving(k));
  }

  /** Whether the app must repaint at the animation rate. */
  busy(): boolean {
    return this.on && this.tweens.busy();
  }

  // ── layout switch ────────────────────────────────────────────────────────────────────────────────────────────

  /** Switch the layout for this session; the open view stays. */
  switchTo(on: boolean): void {
    if (on === this.on) return;
    const s = this.#s;
    this.on = on;
    s.normal();
    s.cursor().anchor = null;
    s.ui.focus = on ? "right" : "main";
    this.scene = "stage";
    this.control = null;
    this.details = false;
    this.lyricsFocus = false;
    this.hover = null;
    this.cover = null;
    this.oldCover = null;
    this.#from = null;
    this.#to = null;
    this.#toKey = "";
    for (const k of ["drawer", "upnext", "dock"] as const) this.tweens.set(k, 0);
    if (on) this.wake();
    // List rows lay out for the width they get.
    s.invalidate();
  }

  /** The geometry the open view's list code reads. */
  geometry(W: number, H: number): Geometry {
    return zenViewGeometry(W, H, this.drawerOpen ? drawerWidth(W) : 0);
  }

  // ── handles and hints ────────────────────────────────────────────────────────────────────────────────────────

  /** A key or the mouse: show the handles, toggles and hints, and hide them again once nothing happens for a while. */
  wake(): void {
    const { hints, autohide_ms } = this.#s.config.ui.zen;
    this.#lastInput = this.#s.now();
    if (this.tweens.target("chrome") < 1) this.tweens.move("chrome", 1, WAKE_MS, "inOut");
    if (hints === "auto" && autohide_ms > 0 && !this.#idleTimer) this.#watchIdle(autohide_ms);
  }

  #watchIdle(ms: number): void {
    this.#idleTimer = this.#s.setTimer(() => {
      this.#idleTimer = null;
      const s = this.#s;
      if (!this.on) return;
      const { hints, autohide_ms } = s.config.ui.zen;
      if (hints !== "auto" || autohide_ms <= 0) return;
      const left = this.#lastInput + autohide_ms - s.now();
      if (left > 0) return this.#watchIdle(left);
      if (s.config.ui.reduce_motion) return;
      this.tweens.move("chrome", 0, HIDE_MS, "inOut");
      s.touch();
    }, ms);
  }

  /** How visible the handles, toggles and hints are. They stay while a panel is open or Tab is on a control. */
  chrome(): number {
    const { hints } = this.#s.config.ui.zen;
    if (hints !== "auto") return hints === "always" ? 1 : 0;
    return this.drawerOpen || this.upNextOpen || this.control || this.#s.ui.dragSeek !== null
      ? 1
      : this.tweens.value("chrome");
  }

  /** The mouse moved over target `id` (null: over nothing that reacts). */
  point(id: string | null, x: number): void {
    this.hover = id ? { id, x } : null;
  }

  // ── navigation ───────────────────────────────────────────────────────────────────────────────────────────────

  openDrawer(): void {
    if (this.upNextOpen) this.#panel("upnext", 0);
    const items = this.drawerItems();
    const here = viewKey(this.#s.ui.view);
    const at =
      this.scene === "browse"
        ? items.findIndex((it) => it.kind !== "classic" && it.view && viewKey(it.view) === here)
        : -1;
    this.drawerIdx = Math.max(0, at >= 0 ? at : items.findIndex(selectableItem));
    this.drawerTop = 0;
    this.#s.ui.focus = "side";
    this.#panel("drawer", 1);
  }

  closeDrawer(): void {
    this.drawerFilter = "";
    if (this.#s.ui.insert === "drawer") this.#s.normal();
    this.#s.ui.focus = this.scene === "browse" ? "main" : "right";
    this.#panel("drawer", 0);
  }

  openUpNext(): void {
    this.upIdx = 0;
    this.upTop = 0;
    this.#s.ui.focus = "right";
    this.#panel("upnext", 1);
  }

  closeUpNext(): void {
    this.#panel("upnext", 0);
  }

  #panel(which: "drawer" | "upnext", to: 0 | 1): void {
    this.tweens.move(which, to, PANEL_MS, to ? "out" : "inOut");
    // The open view gets another width.
    if (which === "drawer") this.#s.invalidate();
  }

  toStage(): void {
    const s = this.#s;
    s.normal();
    s.cursor().anchor = null;
    if (this.drawerOpen) this.closeDrawer();
    this.scene = "stage";
    this.control = null;
    s.ui.focus = "right";
    this.tweens.move("dock", 0, DOCK_MS, "inOut");
  }

  /** A view opened (from anywhere): show it over the dock. */
  viewOpened(): void {
    if (this.drawerOpen) this.closeDrawer();
    if (this.upNextOpen) this.closeUpNext();
    this.details = false;
    this.control = null;
    this.scene = "browse";
    this.#s.ui.focus = "main";
    this.tweens.move("dock", 1, DOCK_MS, "inOut");
  }

  toggleLyrics(on = !this.lyricsFocus): void {
    if (this.scene === "browse") {
      this.toStage();
      on = true;
    }
    this.lyricsFocus = on;
  }

  left(): void {
    if (this.upNextOpen) this.closeUpNext();
    else if (!this.drawerOpen) this.openDrawer();
  }

  right(): void {
    if (this.drawerOpen) this.closeDrawer();
    else if (this.scene === "browse") this.toStage();
    else if (!this.upNextOpen) this.openUpNext();
  }

  /** Esc: close the topmost thing. False when the shell has something to cancel first. */
  peel(): boolean {
    const s = this.#s;
    if (s.mode !== "NORMAL") return false;
    if (this.focus === "browse" && (s.cursor().anchor !== null || s.ui.filter)) return false;
    if (s.toasts.some((t) => t.level === "error" || t.action)) s.dismissErrors();
    else if (this.details) this.details = false;
    else if (this.drawerOpen && this.drawerFilter) this.filterDrawer("");
    else if (this.drawerOpen) this.closeDrawer();
    else if (this.upNextOpen) this.closeUpNext();
    else if (this.control) this.control = null;
    else if (this.scene === "browse") this.toStage();
    else this.lyricsFocus = false;
    return true;
  }

  /** Press one of the stage's controls (Enter, Space or a click). */
  press(id: Control): void {
    const s = this.#s;
    switch (id) {
      case "play":
        return runShared(s, "toggle");
      case "prev":
      case "next":
      case "shuffle":
      case "repeat":
        return runShared(s, id);
      case "like": {
        // The playing track, whatever a view has selected.
        const { focus } = s.ui;
        s.ui.focus = "right";
        runShared(s, "like");
        s.ui.focus = focus;
        return;
      }
      case "lyrics":
        return this.toggleLyrics();
      case "upnext":
        return this.upNextOpen ? this.closeUpNext() : this.openUpNext();
      case "details":
        this.details = !this.details;
    }
  }

  // ── drawer ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** The sidebar's entries and the way back to the classic layout, or what matches the drawer's filter. */
  drawerItems(): DrawerItem[] {
    const s = this.#s;
    const items: DrawerItem[] = [
      ...sidebarEntries(s),
      { kind: "sep", label: "", icon: "" },
      { kind: "classic", label: "Classic layout", icon: s.glyphs.half },
    ];
    const q = this.drawerFilter.toLowerCase();
    return q
      ? items.filter((it) => selectableItem(it) && fuzzyHas(q, it.label.toLowerCase()))
      : items;
  }

  filterDrawer(q: string): void {
    this.drawerFilter = q;
    this.drawerIdx = Math.max(0, this.drawerItems().findIndex(selectableItem));
    this.drawerTop = 0;
  }

  /** INSERT in the drawer. */
  drawerKey(k: Key, printed: string | null): void {
    if (k === "Esc") {
      this.filterDrawer("");
      this.#s.normal();
    } else if (k === "Enter") {
      this.#s.normal();
      this.openDrawerItem(this.drawerIdx);
    } else if (k === "Up" || k === "Down") this.moveDrawer(k === "Up" ? -1 : 1);
    else if (k === "BS") this.filterDrawer([...this.drawerFilter].slice(0, -1).join(""));
    else if (k === "C-u") this.filterDrawer("");
    else if (printed) this.filterDrawer(this.drawerFilter + printed);
  }

  moveDrawer(n: number): void {
    const items = this.drawerItems();
    const dir = Math.sign(n);
    for (let left = Math.abs(n); left > 0; left--) {
      let j = this.drawerIdx + dir;
      while (items[j] && !selectableItem(items[j]!)) j += dir;
      if (!items[j]) break;
      this.drawerIdx = j;
    }
  }

  openDrawerItem(i: number): void {
    const it = this.drawerItems()[i];
    if (!it) return;
    if (it.kind === "classic") toggleZen(this.#s);
    else if (it.view) this.#s.goView(it.view);
  }

  // ── up next ──────────────────────────────────────────────────────────────────────────────────────────────────

  /** What plays after the current track: the queue, then what autoplay would add. */
  upNext(): UpNextItem[] {
    const q = this.#s.d.queue;
    if (!q) return [];
    return [
      ...q.items
        .slice(q.index + 1)
        .map((it): UpNextItem => ({ track: it.track, data: { queue: it.index } })),
      ...(q.autoplay.enabled ? q.autoplay.items : []).map((it): UpNextItem => ({
        track: it.track,
        data: { autoplay: it.index },
      })),
    ];
  }

  moveUpNext(n: number): void {
    this.upIdx = Math.max(0, Math.min(this.upNext().length - 1, this.upIdx + n));
  }

  playUpNext(i: number): void {
    const it = this.upNext()[i];
    if (!it) return;
    playQueued(this.#s, it.data, it.track);
    this.upIdx = 0;
    this.upTop = 0;
  }

  // ── what a frame needs ───────────────────────────────────────────────────────────────────────────────────────

  /** Notice what changed since the last frame (track, cover, lyrics line) and start its transition. */
  follow(line: number): void {
    const s = this.#s;
    const t = s.d.player?.track ?? null;
    if (this.#lyricTrack !== (t?.id ?? null)) {
      this.#lyricTrack = t?.id ?? null;
      this.line = line;
      this.tweens.set("lyric", 1);
    } else if (line !== this.line) {
      this.line = line;
      this.#start("lyric", LYRIC_MS, "out");
    }
    this.#followCover(t);
  }

  #start(key: Moving, ms: number, ease: "out" | "inOut" | "linear"): void {
    this.tweens.set(key, 0);
    this.tweens.move(key, 1, ms, ease);
    this.#s.touch();
  }

  #followCover(t: TrackInfo | null): void {
    const s = this.#s;
    const info = t && s.art.cover(t);
    if (!t || !this.cover) this.cover = t;
    else if (this.cover.id !== t.id && info) {
      this.#waitingSince ??= s.now();
      if (info.state !== "pending" || s.now() - this.#waitingSince > COVER_WAIT_MS) {
        const same = s.art.cover(this.cover).id === info.id && this.cover.album === t.album;
        this.oldCover = same ? null : this.cover;
        this.cover = t;
        this.#waitingSince = null;
        if (!same) this.#start("wipe", WIPE_MS, "inOut");
      }
    } else this.#waitingSince = null;
    if (this.oldCover && !this.tweens.moving("wipe")) this.oldCover = null;

    // The colours follow the track as soon as they are known; until then the old ones stay.
    if (info?.state === "pending" && !info.palette && this.#to) return;
    const { background } = s.config.ui.zen;
    const p = info?.palette ?? null;
    const key = `${s.theme.name}|${s.theme.bg}|${background}|${p ? Object.values(p).join() : ""}`;
    if (key === this.#toKey) return;
    const to = zenPalette(p, s.theme, background);
    this.#from = this.#to ? this.palette() : to;
    this.#to = to;
    this.#toKey = key;
    this.#start("palette", PALETTE_MS, "inOut");
  }

  /** The palette now: on its way from the last track's to this one's. */
  palette(): ZenPalette {
    const to = this.#to ?? zenPalette(null, this.#s.theme, "theme");
    if (!this.#from || !this.tweens.moving("palette")) return to;
    const step = this.#ssh || this.#slow ? PALETTE_MS / PALETTE_STEPS : 0;
    return mixPalette(this.#from, to, this.tweens.value("palette", step));
  }

  look(): ZenLook {
    const palette = this.palette();
    const base = this.#s.theme;
    const key = `${base.name}|${palette.top}|${palette.bottom}|${palette.accent}|${palette.text}`;
    if (this.#look?.key !== key)
      this.#look = { key, look: { palette, theme: zenTokens(palette, base) } };
    return this.#look.look;
  }

  dispose(): void {
    this.#idleTimer?.();
    this.#idleTimer = null;
  }

  /** How long the last frame took to paint. */
  painted(ms: number): void {
    this.#slow = ms > SLOW_PAINT_MS;
  }
}

export const selectableItem = (it: DrawerItem): boolean =>
  it.kind === "classic" || sideSelectable(it);

/** `Z`: the other layout, for this session. */
export function toggleZen(s: Store, on = !s.zen.on): void {
  s.zen.switchTo(on);
  const key = keyFor(s, "ui.zen");
  s.toast(`${on ? "Zen" : "Classic"} layout${key ? ` · ${key} switches back` : ""}`);
}

/** Motion in panels that aren't lists of their own: rows per action. */
const PANEL_ROWS: Partial<Record<ActionId, number>> = {
  up: -1,
  down: 1,
  pageUp: -10,
  pageDown: 10,
  halfUp: -5,
  halfDown: 5,
  top: -Number.MAX_SAFE_INTEGER,
  bottom: Number.MAX_SAFE_INTEGER,
};

/** Actions on a list's selection: with no list in front, there is nothing they could mean. */
const LIST_ONLY: ReadonlySet<ActionId> = new Set<ActionId>([
  "visual",
  "selectMode",
  "extendLine",
  "extendUp",
  "extendDown",
  "selectAll",
  "collapse",
  "searchNext",
  "searchPrev",
]);

/**
 * What an action means in Zen, after the open view had its chance. Returns false for everything that works as in the
 * classic layout.
 */
export function zenAction(s: Store, action: ActionId, count: number): boolean {
  const z = s.zen;
  const { focus } = z;
  const rows = PANEL_ROWS[action];
  if (rows !== undefined) {
    if (focus === "browse") return false;
    const n = action === "up" || action === "down" ? rows * count : rows;
    if (focus === "drawer") z.moveDrawer(Math.max(-1e4, Math.min(1e4, n)));
    else if (focus === "upnext") z.moveUpNext(n);
    else if (action === "up" || action === "down")
      runShared(s, action === "up" ? "volUp" : "volDown", count);
    return true;
  }
  if (focus !== "browse" && LIST_ONLY.has(action)) return true;
  switch (action) {
    case "focusLeft":
      z.left();
      return true;
    case "focusRight":
      z.right();
      return true;
    case "focusNext":
    case "focusPrev":
      if (focus === "stage") {
        const n = CONTROLS.length;
        const at = z.control ? CONTROLS.indexOf(z.control) : action === "focusNext" ? -1 : n;
        z.control = CONTROLS[(at + (action === "focusNext" ? 1 : n - 1)) % n]!;
      }
      return true;
    case "toggle":
      // Space presses the control Tab is on.
      if (focus !== "stage" || !z.control) return false;
      z.press(z.control);
      return true;
    case "open":
      if (focus === "drawer") z.openDrawerItem(z.drawerIdx);
      else if (focus === "upnext") z.playUpNext(z.upIdx);
      else if (focus === "stage") z.press(z.control ?? "play");
      else return false;
      return true;
    case "cancel":
      return z.peel();
    case "toggleInfo":
      z.details = !z.details;
      return true;
    case "lyrics":
      if (!s.d.player?.track) return false;
      z.toggleLyrics();
      return true;
    case "filter":
      if (focus === "browse") return false;
      if (focus === "drawer") s.enterInsert("drawer");
      else s.goView({ id: "search", arg: "" });
      return true;
    case "remove":
    case "moveUp":
    case "moveDown": {
      if (focus !== "upnext") return false;
      const it = z.upNext()[z.upIdx];
      if (!it) return true;
      if (action === "remove") removeQueued(s, [it.data]);
      else if (moveInQueue(s, it.data, action === "moveUp" ? -1 : 1))
        z.moveUpNext(action === "moveUp" ? -1 : 1);
      z.moveUpNext(0);
      return true;
    }
    default:
      return false;
  }
}

/** `goView` in Zen: Lyrics is part of the stage. Returns true when no view has to open. */
export function opensOnStage(s: Store, ref: ViewRef): boolean {
  if (ref.id !== "lyrics") return false;
  s.zen.toggleLyrics(true);
  return true;
}
