import type { TrackInfo } from "../../ipc/protocol.ts";
import { type TrackColumns, colsFor } from "../layout.ts";
import { keepVisible, selectable, snap } from "../store/cursor.ts";
import { artistsOf, type Store } from "../store/index.ts";
import { moveBy, scrollToFraction } from "../store/actions.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { fmtDuration, pad, padL, truncEnd } from "../text.ts";
import { isLowConfidence } from "../views/tracks.ts";
import type { Row, Seg, TrackRow, ViewId } from "../views/types.ts";
import type { Canvas, Color, Rect } from "./canvas.ts";

/** Main pane (DemoSpec §1 "Main-pane vertical layout", §3): frame, list window, header, filter, detail, foot. */

/** Single-pane tabs (< 70 columns): the numbered views. */
const TABS: { id: ViewId; label: string; icon: keyof Store["glyphs"] }[] = [
  { id: "search", label: "Search", icon: "search" },
  { id: "liked", label: "Liked", icon: "heart" },
  { id: "playlists", label: "Playlists", icon: "lists" },
  { id: "queue", label: "Queue", icon: "queue" },
  { id: "downloads", label: "Downloads", icon: "dl" },
  { id: "accounts", label: "Accounts", icon: "accounts" },
  { id: "settings", label: "Settings", icon: "settings" },
  { id: "sync", label: "Sync", icon: "review" },
];

/** Rows a wheel notch moves. */
export const WHEEL_ROWS = 3;

/** The detail footer only shows while the list above it keeps this many rows. */
const MIN_LIST_ROWS = 3;

/** Where the list rows go this frame (also used by mouse handling and tests). */
export interface ListLayout {
  /** Content area inside the border. */
  inner: Rect;
  /** Rows of the list window. */
  list: Rect;
  headerY: number | null;
  filterY: number | null;
  detailY: number | null;
  detailLines: Seg[][];
  tabsY: number | null;
  head: Rect | null;
}

export function listLayout(s: Store): ListLayout {
  const g = s.geo();
  const def = s.view();
  const ctx = s.ctx();
  let y = g.iy;
  let h = g.ih;
  const inner = { x: g.ix, y, w: g.iw, h };
  let tabsY: number | null = null;
  if (g.singlePane) {
    tabsY = y;
    y += 2;
    h -= 2;
  }
  let head: Rect | null = null;
  if (def.head) {
    const hh = def.head.height(ctx);
    head = { x: g.ix, y, w: g.iw, h: hh };
    y += hh;
    h -= hh;
  }
  let filterY: number | null = null;
  if (s.ui.filter || s.ui.insert === "filter") {
    filterY = g.iy + g.ih - 1;
    h -= 1;
  }
  const row = def.detail ? s.currentRow() : undefined;
  let detailLines = row && def.detail ? def.detail(row, ctx) : [];
  // On a short screen the list keeps its rows and the detail footer goes.
  if (h - detailLines.length - 1 < MIN_LIST_ROWS) detailLines = [];
  if (detailLines.length) h -= detailLines.length + 1;
  let headerY: number | null = null;
  if (def.kind === "tracks") {
    headerY = y;
    y += 1;
    h -= 1;
  }
  const detailY = detailLines.length ? y + Math.max(0, h) : null;
  return {
    inner,
    list: { x: g.ix, y, w: g.iw, h: Math.max(0, h) },
    headerY,
    filterY,
    detailY,
    detailLines,
    tabsY,
    head,
  };
}

export function drawMain(c: Canvas, s: Store): void {
  const g = s.geo();
  const def = s.view();
  const ctx = s.ctx();
  const focused = s.ui.focus === "main";
  const box = { x: g.main.x, y: g.bodyY, w: g.main.w, h: g.bodyH };
  if (box.w < 4 || box.h < 3) return;
  c.box(box, { heavy: focused, color: focused ? "accent" : "border" });
  const scroll = (dir: -1 | 1) => {
    s.ui.focus = "main";
    // A view that draws itself has no rows to move over: it gets the keys it scrolls with.
    if (def.kind === "custom") def.onAction?.(dir < 0 ? "up" : "down", WHEEL_ROWS, ctx);
    else moveBy(s, dir * WHEEL_ROWS, false);
  };
  c.hit({ rect: box, click: () => (s.ui.focus = "main"), wheel: scroll });

  const title = ` ${def.title(ctx)} `;
  const tw = c.text(box.x + 2, box.y, title, focused ? "accent" : "text", {
    bold: true,
    max: box.w - 4,
  });
  const sub = def.sub?.(ctx);
  if (sub) c.text(box.x + 2 + tw, box.y, `${sub} `, "text_dim", { max: box.w - 4 - tw });

  const L = listLayout(s);
  // Nothing inside reaches the border, whatever a view draws on a small screen.
  c.clip(L.inner, () => {
    if (L.tabsY !== null) drawTabs(c, s, L.inner.x, L.tabsY, L.inner.w);
    if (L.head && def.head) def.head.draw(c, L.head, ctx);
    if (def.kind === "custom")
      def.draw?.(c, { x: L.inner.x, y: L.list.y, w: L.inner.w, h: L.list.h }, ctx);
    else drawList(c, s, L);
    if (L.detailY !== null) drawDetail(c, L, L.inner.w);
    if (L.filterY !== null) drawFilterLine(c, s, L.inner.x, L.filterY, L.inner.w);
  });
  if (def.kind !== "custom") drawScrollbar(c, s, L.list);

  const foot = def.foot?.(ctx);
  if (foot) {
    const t = ` ${truncEnd(foot, box.w - 6)} `;
    c.textR(box.x + box.w - 2, box.y + box.h - 1, t, "text_dim");
  }
}

function drawTabs(c: Canvas, s: Store, x0: number, y: number, w: number): void {
  let x = x0;
  const cur = s.ui.view.id;
  for (const t of TABS) {
    const icon = s.glyphs[t.icon];
    const on = t.id === cur;
    const text = on ? `[${icon} ${t.label}]` : ` ${icon} `;
    const tw = Bun.stringWidth(text);
    if (x + tw > x0 + w) break;
    c.text(x, y, text, on ? "accent" : "text_dim", { bold: on });
    c.hit({ rect: { x, y, w: tw, h: 1 }, click: () => s.goView({ id: t.id, arg: "" }) });
    x += tw + 1;
  }
}

/** The detail footer under the list, below a rule `ruleW` wide. */
export function drawDetail(c: Canvas, L: ListLayout, ruleW: number): void {
  const { x, w } = L.inner;
  c.text(x, L.detailY!, LITERAL.hline.repeat(ruleW), "border");
  L.detailLines.forEach((segs, i) => drawSegs(c, x, L.detailY! + 1 + i, w, segs, null));
}

export function drawFilterLine(c: Canvas, s: Store, x: number, y: number, w: number): void {
  c.text(x, y, "/", "accent", { bold: true });
  let n = 0;
  for (const r of s.rows()) if (selectable(r)) n++;
  const count = `${n} match${n === 1 ? "" : "es"}`;
  const tw = c.text(x + 2, y, s.ui.filter, "text", { max: Math.max(0, w - count.length - 4) });
  if (s.ui.insert === "filter") c.text(x + 2 + tw, y, LITERAL.cursor, "accent");
  c.textR(x + w, y, count, "text_dim");
  c.hit({ rect: { x, y, w, h: 1 }, click: () => s.enterInsert("filter") });
}

export function drawList(c: Canvas, s: Store, L: ListLayout): void {
  const def = s.view();
  const ctx = s.ctx();
  const rows = s.rows();
  const { list } = L;
  const cols = colsFor(list.w);
  if (L.headerY !== null) drawHeader(c, list.x, L.headerY, cols);
  const cur = s.cursor();
  cur.cur = snap(rows, cur.cur);
  keepVisible(cur, list.h, rows.length);
  // A filter searches everything: the whole list is "visible" to paged views.
  if (s.ui.filter) def.visible?.(ctx, 0, Number.MAX_SAFE_INTEGER);
  else def.visible?.(ctx, cur.top, cur.top + list.h);

  if (!rows.some(selectable)) {
    // Headers stay (Queue's sections); the message goes below them, or one row down in an empty list.
    const shown = Math.min(rows.length, list.h);
    for (let i = 0; i < shown; i++) drawRow(c, s, rows[i]!, i, list, cols);
    const msg = s.ui.filter
      ? `No matches for “${s.ui.filter}”`
      : (def.empty?.(ctx) ?? "Nothing here yet");
    const y = list.y + Math.min(list.h - 1, shown || 1);
    c.text(list.x, y, msg, "text_dim", { italic: true, max: list.w });
    return;
  }
  const end = Math.min(rows.length, cur.top + list.h);
  for (let i = cur.top; i < end; i++) drawRow(c, s, rows[i]!, i, list, cols);
}

/** Scrollbar in the main pane's right border column, beside the list rows. */
function drawScrollbar(c: Canvas, s: Store, list: Rect): void {
  const rows = s.rows();
  const cur = s.cursor();
  if (rows.length > list.h && list.h > 0) {
    const x = s.geo().main.x + s.geo().main.w - 1;
    const size = Math.max(1, Math.round((list.h * list.h) / rows.length));
    const pos = Math.round(((list.h - size) * cur.top) / Math.max(1, rows.length - list.h));
    for (let k = 0; k < list.h; k++)
      c.text(
        x,
        list.y + k,
        k >= pos && k < pos + size ? LITERAL.thumb : LITERAL.vline,
        k >= pos && k < pos + size ? "accent" : "border",
      );
    const to = (py: number) => scrollToFraction(s, (py - list.y) / Math.max(1, list.h - 1), list.h);
    c.hit({
      rect: { x, y: list.y, w: 1, h: list.h },
      click: (_px, py) => to(py),
      drag: (_px, py) => {
        to(py);
        s.touch();
      },
    });
  }
}

function drawHeader(c: Canvas, x: number, y: number, C: TrackColumns): void {
  const st = { bold: true };
  c.text(x, y, `${padL("#", 3)} `, "text_dim", st);
  let cx = x + C.idx + C.mark;
  c.text(cx, y, "Title", "text_dim", st);
  cx += C.title;
  c.text(cx, y, "Artist", "text_dim", st);
  cx += C.artist;
  if (C.album > 0) c.text(cx, y, "Album", "text_dim", st);
  cx += C.album;
  if (C.src) c.text(cx, y, "Src", "text_dim", st);
  cx += C.src + C.like;
  c.text(cx, y, `${padL("Time", 5)} `, "text_dim", st);
}

/** Row `i` of the list at its window position: cursor marks, selection background, then the content. */
function drawRow(c: Canvas, s: Store, r: Row, i: number, list: Rect, cols: TrackColumns): void {
  const cur = s.cursor();
  const y = list.y + i - cur.top;
  const x = list.x;
  if (r.type === "header") {
    if (r.style === "note") c.text(x, y, r.text, "text_dim", { italic: true, max: list.w });
    else c.text(x, y, r.text, "text_dim", { bold: true, max: list.w });
    return;
  }
  const focused = s.ui.focus === "main";
  const isCur = i === cur.cur;
  const inSel =
    cur.anchor !== null && i >= Math.min(cur.anchor, cur.cur) && i <= Math.max(cur.anchor, cur.cur);
  const hl = (isCur && focused) || inSel;
  const { on: zen } = s.zen;
  if (hl) c.fill(x - 1, y, list.w + (zen ? 2 : 1), 1, "sel_bg");
  const bg = hl ? { bg: "sel_bg" as Color } : {};
  if (hl && zen) {
    // A pill: half cells round off both ends.
    c.text(x - 2, y, "▐", "sel_bg");
    c.text(x + list.w + 1, y, "▌", "sel_bg");
  }
  if (isCur && focused && zen) {
    // The pill marks it.
  } else if (isCur && focused) c.text(x - 1, y, s.glyphs.bar, "sel_text", bg);
  else if (isCur) c.text(x - 1, y, s.glyphs.sel, "accent");
  else if (inSel) c.text(x - 1, y, LITERAL.thumb, "sel_text", bg);
  const select = () => {
    s.ui.focus = "main";
    cur.cur = i;
    if (s.mode === "NORMAL") cur.anchor = null;
  };
  c.hit({
    rect: { x: x - 1, y, w: list.w + 1, h: 1 },
    click: select,
    dblclick: () => {
      s.ui.focus = "main";
      cur.cur = i;
      s.run("open");
    },
  });
  if (r.type === "track") drawTrack(c, s, r, x, y, cols, hl);
  else if (r.type === "item") drawSegs(c, x, y, list.w, r.segs, hl ? "sel_text" : null, select);
  else
    c.text(x + cols.idx + cols.mark, y, "loading…", hl ? "sel_text" : "text_dim", { italic: true });
}

/** Segments left to right; `force` overrides colours (the selected row). `select` runs before a segment's click. */
export function drawSegs(
  c: Canvas,
  x0: number,
  y: number,
  w: number,
  segs: readonly Seg[],
  force: Color | null,
  select?: () => void,
): void {
  let x = x0;
  for (const sg of segs) {
    if (sg.at !== undefined) x = x0 + sg.at;
    const room = x0 + w - x;
    if (room <= 0) break;
    const text = sg.w !== undefined ? pad(sg.text, Math.min(sg.w, room)) : sg.text;
    const used = c.text(x, y, text, force ?? sg.fg ?? "text", {
      bold: sg.bold,
      italic: sg.italic,
      underline: sg.underline,
      max: room,
    });
    const taken = sg.w !== undefined ? Math.min(sg.w, room) : used;
    const { click } = sg;
    if (click)
      c.hit({
        rect: { x, y, w: taken, h: 1 },
        click: () => {
          select?.();
          click();
        },
      });
    x += taken;
  }
}

function drawTrack(
  c: Canvas,
  s: Store,
  r: TrackRow,
  x: number,
  y: number,
  C: TrackColumns,
  hl: boolean,
): void {
  const t: TrackInfo = r.track;
  const g = s.glyphs;
  const p = s.d.player;
  const playing = r.playing ?? (p?.track?.id === t.id && p.status !== "stopped");
  const fg = (base: Color): Color => (hl ? "sel_text" : base);
  c.text(x, y, `${padL(r.num, 3)} `, fg("text_dim"));
  let cx = x + C.idx;
  if (playing) c.text(cx, y, p?.status === "playing" ? g.play : g.pause, fg("accent"));
  cx += C.mark;
  const titleFg = fg(playing ? "accent" : "text");
  if (isLowConfidence(t)) {
    const tt = truncEnd(t.title, Math.max(1, C.title - 3));
    const tw = c.text(cx, y, tt, titleFg, { bold: playing });
    c.text(cx + tw + 1, y, g.warn, fg("warn"));
  } else c.text(cx, y, pad(t.title, C.title - 1), titleFg, { bold: playing });
  cx += C.title;
  c.text(cx, y, pad(artistsOf(t), C.artist - 1), fg("text"));
  cx += C.artist;
  if (C.album > 0) c.text(cx, y, pad(t.album ?? "", C.album - 1), fg("text_dim"));
  cx += C.album;
  if (C.src) {
    const S = t.services.includes("spotify");
    const Y = t.services.includes("ytmusic");
    c.text(cx, y, S ? "S" : g.dot, fg(S ? "spot" : "border"));
    c.text(cx + 1, y, Y ? "Y" : g.dot, fg(Y ? "ytm" : "border"));
    c.text(cx + 2, y, t.local ? g.down : g.dot, fg(t.local ? "ok" : "border"));
  }
  cx += C.src;
  if (s.likedOn(t).length > 0) c.text(cx, y, g.heart, fg("err"));
  cx += C.like;
  c.text(cx, y, `${padL(fmtDuration(t.durationMs), 5)} `, fg("text_dim"));
}
