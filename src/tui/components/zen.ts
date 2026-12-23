import { ENGINE_NAME } from "../../cli/format.ts";
import { type Hex, mix } from "../../core/color.ts";
import type { TrackInfo } from "../../ipc/protocol.ts";
import { displaySeq } from "../keymap/index.ts";
import type { ActionId } from "../keymap/types.ts";
import {
  DOCK_ROWS,
  dockCover,
  drawerWidth,
  upNextWidth,
  type ZenGeometry,
  zenGeometry,
} from "../layout.ts";
import { keyFor, moveBy, nudgeVolume, runShared, seekToLine, setVolume } from "../store/actions.ts";
import { keepVisible } from "../store/cursor.ts";
import { artistsOf, SERVICE_LABEL, type Store } from "../store/index.ts";
import { type Control, selectableItem, type UpNextItem, type Zen } from "../store/zen.ts";
import { fmtTime, padL } from "../text.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { faint, sheet } from "../theme/zen.ts";
import type { Canvas, Color, Hit, Rect, TextStyle } from "./canvas.ts";
import {
  discordChip,
  hintText,
  MODE_BG,
  networkBadge,
  seekTarget,
  serviceChip,
  sourceText,
  VOLUME_STEP,
} from "./frame.ts";
import { drawDetail, drawFilterLine, drawList, listLayout, WHEEL_ROWS } from "./main.ts";
import { overlayBox } from "./overlays.ts";
import { currentLine, drawInitials, matchText } from "./right.ts";

/**
 * Paints Zen (`store/zen.ts` has its state): the stage with cover, lyrics and controls, a view over the docked player,
 * the drawer and the up-next panel, on a background tinted by the cover. Positions and fades read the tweens and
 * nothing here waits, so any moment of a transition is one ordinary frame.
 */

/** The cover flies between stage and dock in steps of two frames: each step places the image again. */
const FLIGHT_STEP_MS = 66;
/** The dock rises by this many rows as it appears. */
const DOCK_RISE = 5;
/** Below this width the hints shrink to the essentials. */
const FULL_HINTS_COLS = 70;
/** Transport narrower than this drops the volume, then the times. */
const VOLUME_MIN_COLS = 48;
const TIMES_MIN_COLS = 32;
const VOLUME_BARS = 5;
/** The dock shows lyrics from this width on. */
const DOCK_LYRICS_COLS = 96;
/** What the dock's controls take on its right, and the text left of them needs at least. */
const DOCK_CONTROLS = 26;
const DOCK_TEXT = 12;
/** The farthest lyrics line gives up at most this much of its colour. */
const LYRICS_FADE = 0.4;

interface Frame {
  c: Canvas;
  s: Store;
  z: Zen;
  W: number;
  H: number;
  /** Background of row `y`. */
  row: (y: number) => Hex;
  light: boolean;
  /** Visibility of handles, toggles and hints. */
  chrome: number;
  track: TrackInfo | null;
}

export function paintZen(c: Canvas, s: Store): void {
  const started = performance.now();
  const z = s.zen;
  const { W, H } = c;
  const track = s.d.player?.track ?? null;
  const lyrics = track && s.d.lyrics?.trackId === track.id ? s.d.lyrics : null;
  z.follow(lyrics ? currentLine(lyrics, s.position()) : -1);
  const { palette, theme } = z.look();
  c.theme = theme;
  c.soft = true;
  c.hardEdges = true;
  const rows = Array.from({ length: H }, (_, y) =>
    mix(palette.top, palette.bottom, H > 1 ? y / (H - 1) : 0),
  );
  rows.forEach((bg, y) => c.fill(0, y, W, 1, bg));
  const f: Frame = {
    c,
    s,
    z,
    W,
    H,
    row: (y) => rows[Math.max(0, Math.min(H - 1, y))]!,
    light: palette.light,
    chrome: z.chrome(),
    track,
  };

  const drawer = z.tweens.value("drawer");
  const upNext = z.tweens.value("upnext");
  const dock = z.tweens.value("dock");
  const { zen, show_art } = s.config.ui;
  const cell = s.art.cell();
  const cellRatio = cell.height / cell.width;
  const g = zenGeometry(W, H, {
    cellRatio,
    lines: zen.lyric_lines,
    lyricsFocus: z.lyricsFocus,
    cover: show_art,
    drawer,
    upNext,
  });
  const left = Math.round(drawer * drawerWidth(W));
  const dockY = H - DOCK_ROWS;
  // The stage is gone half way, the view comes in over the rest.
  const stageAlpha = Math.max(0, 1 - dock * 1.8);
  const viewAlpha = Math.max(0, (dock - 0.35) / 0.65);

  if (stageAlpha > 0) {
    if (g.cover && track) drawHalo(f, g.cover, stageAlpha);
    c.fade(stageAlpha, f.row, () => (track ? drawStage(f, g, track) : drawNothing(f, g)));
  }
  if (viewAlpha > 0)
    c.fade(viewAlpha, f.row, () =>
      drawView(f, left + Math.round((1 - viewAlpha) * 6), viewAlpha === 1),
    );
  const rise = Math.round((1 - dock) * DOCK_RISE);
  if (dock > 0.02) c.fade(dock, f.row, () => drawDock(f, dockY + rise, left, cellRatio));
  if (track && show_art) {
    const flight = z.tweens.value("dock", FLIGHT_STEP_MS);
    const to = dockCover(H, cellRatio, left);
    const docked = { ...to, y: to.y + Math.round((1 - flight) * DOCK_RISE) };
    if (g.cover) drawCover(f, between(g.cover, docked, flight), cellRatio);
    else if (dock > 0.02) drawCover(f, docked, cellRatio);
  }
  const right = Math.round(upNext * upNextWidth(W));
  drawChrome(f, dock, left, right);
  c.recordCovers = true;
  if (drawer > 0.01) drawDrawer(f, left);
  if (upNext > 0.01) drawUpNext(f, W - right);
  if (z.details && track) drawDetails(f, track);
  drawMode(f, dock > 0.5 ? dockY - 1 : H - 1);
  c.recordCovers = false;
  z.painted(performance.now() - started);
}

const between = (a: Rect, b: Rect, t: number): Rect => {
  const at = (x: number, y: number) => Math.round(x + (y - x) * t);
  return { x: at(a.x, b.x), y: at(a.y, b.y), w: at(a.w, b.w), h: at(a.h, b.h) };
};

// ── shared pieces ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Text centred on column `cx`; returns where it starts. */
function centered(
  c: Canvas,
  cx: number,
  y: number,
  s: string,
  fg: Color,
  st: TextStyle & { max: number },
): number {
  const x = Math.round(cx - Math.min(st.max, Bun.stringWidth(s)) / 2);
  c.text(x, y, s, fg, st);
  return x;
}

/** Whether `id` is under the pointer or Tab is on it. */
const lit = (z: Zen, id: string) => z.hover?.id === id || z.control === id;

/** A control: accent, underlined and bold while it is `lit`, so focus shows without colour too. */
function button(
  f: Frame,
  id: Control,
  x: number,
  y: number,
  text: string,
  fg: Color,
  bold = false,
): number {
  const on = lit(f.z, id);
  const w = f.c.text(x, y, text, on ? "accent" : fg, { underline: on, bold: bold || on });
  f.c.hit({ id, rect: { x, y, w, h: 1 }, click: () => f.z.press(id) });
  return x + Bun.stringWidth(text);
}

function playButton(f: Frame, x: number, y: number): number {
  const { c, s, z } = f;
  const g = s.glyphs;
  const icon = s.d.player?.status === "playing" ? g.pause : g.play;
  c.text(x, y, ` ${icon} `, "accent_text", {
    bg: lit(z, "play") ? "text" : "accent",
    bold: true,
    underline: z.control === "play",
  });
  c.hit({ id: "play", rect: { x, y, w: 3, h: 1 }, click: () => z.press("play") });
  return x + 3;
}

const ascii = (s: Store) => s.config.ui.icons === "ascii";
const prevIcon = (s: Store) => (ascii(s) ? "<<" : "«");
const nextIcon = (s: Store) => (ascii(s) ? ">>" : "»");

function heart(f: Frame, t: TrackInfo, x: number, y: number): void {
  const { s } = f;
  const liked = s.likedOn(t).length > 0;
  button(f, "like", x, y, liked ? s.glyphs.heart : s.glyphs.noheart, liked ? "err" : "text_dim");
}

/** Position in ms (whole seconds with reduced motion) and the fraction of the track, a drag's while one runs. */
function progress(s: Store, t: TrackInfo): { pos: number; dur: number; at: number } {
  const dur = s.d.player?.durationMs ?? t.durationMs;
  const now = s.position();
  const pos = s.config.ui.reduce_motion ? Math.floor(now / 1000) * 1000 : now;
  return { pos, dur, at: s.ui.dragSeek ?? (dur > 0 ? Math.min(1, pos / dur) : 0) };
}

/** `▮▮▮▯▯`, and what a click or a drag on it, the wheel, and a click on the number do. */
function volume(f: Frame, x: number, y: number, label: string): void {
  const { c, s, z } = f;
  const p = s.d.player!;
  const on = Math.round(((p.muted ? 0 : p.volume) / 100) * VOLUME_BARS);
  const g = s.glyphs;
  const wheel = (dir: -1 | 1) => nudgeVolume(s, -dir * VOLUME_STEP);
  const set = (px: number) => setVolume(s, ((px - x + 1) * 100) / VOLUME_BARS, true);
  const fg = z.hover?.id === "volume" ? "accent" : "text";
  c.text(x, y, g.vol.repeat(on) + g.voloff.repeat(VOLUME_BARS - on), fg);
  c.hit({ id: "volume", rect: { x, y, w: VOLUME_BARS, h: 1 }, click: set, drag: set, wheel });
  const lx = x + VOLUME_BARS + 1;
  const w = c.text(lx, y, label, "text_dim");
  c.hit({ id: "volume", rect: { x: lx, y, w, h: 1 }, click: () => runShared(s, "mute"), wheel });
}

/** The key for `action` as the hints show it: the keymap's own one before the shared one. */
function keyHint(s: Store, action: ActionId): string {
  const b = s.engine.bindingsFor(action).at(-1);
  const shown = b ? displaySeq(b) : "";
  return ARROWS[shown] ?? shown.replace("Space", "␣");
}
const ARROWS: Record<string, string> = { Left: "←", Right: "→", Up: "↑", Down: "↓" };

/** The hints that fit in `room` cells: the ones before the last (help) give way first. */
function hints(f: Frame, scene: "stage" | "browse", room: number): string {
  const k = (a: ActionId) => keyHint(f.s, a);
  const parts =
    scene === "browse"
      ? [
          `${k("focusRight")} now playing`,
          `${k("focusLeft")} library`,
          `${k("filter")} filter`,
          "↵ play",
          `${k("ui.zen")} classic`,
          `${k("help")} help`,
        ]
      : f.W < FULL_HINTS_COLS
        ? [
            `${k("focusLeft")} library`,
            `${k("focusRight")} up next`,
            `${k("toggle")} play`,
            `${k("help")} help`,
          ]
        : [
            `${k("focusLeft")} library`,
            `${k("focusRight")} up next`,
            `${k("toggle")} play`,
            `${k("up")}${k("down")} volume`,
            `${k("lyrics")} lyrics`,
            `${k("ui.zen")} classic`,
            `${k("help")} help`,
          ];
  const sep = scene === "browse" ? "   " : "  ";
  while (parts.length > 1 && Bun.stringWidth(parts.join(sep)) > room) parts.splice(-2, 1);
  return parts.join(sep);
}

// ── cover ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Two rings of accent-tinted background around the cover. */
function drawHalo(f: Frame, r: Rect, alpha: number): void {
  if (r.h <= 6) return;
  for (const [dx, dy, strength] of [
    [3, 2, 0.05],
    [1, 1, 0.1],
  ] as const)
    for (let y = Math.max(0, r.y - dy); y < Math.min(f.H, r.y + r.h + dy); y++)
      f.c.fill(r.x - dx, y, r.w + 2 * dx, 1, mix(f.row(y), f.c.theme.accent, strength * alpha));
}

/** The cover, or both covers side by side while a new one wipes over the old from the left. */
function drawCover(f: Frame, slot: Rect, cellRatio: number): void {
  const { z } = f;
  const { cover, oldCover } = z;
  if (!cover) return;
  const cut = oldCover ? Math.round(slot.w * z.tweens.value("wipe")) : slot.w;
  if (oldCover) coverPart(f, slot, oldCover, cut, slot.w, cellRatio);
  coverPart(f, slot, cover, 0, cut, cellRatio);
}

function coverPart(
  f: Frame,
  slot: Rect,
  t: TrackInfo,
  from: number,
  to: number,
  cellRatio: number,
): void {
  if (to <= from) return;
  const { c, s, z } = f;
  const clear = (cv: Canvas) => {
    for (let y = slot.y; y < slot.y + slot.h; y++) cv.fill(slot.x, y, slot.w, 1, f.row(y));
  };
  if (s.art.drawCover(c, slot, t, { from, to, still: !z.moving, clear })) return;
  // Square like a cover, whatever the slot rounds to.
  const w = Math.min(slot.w, Math.round(slot.h * cellRatio));
  const block = { ...slot, x: slot.x + from, w: Math.min(w, to) - from };
  if (block.w > 0) drawInitials(c, s, block, t, s.art.cover(t).color);
}

// ── stage ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function drawNothing(f: Frame, g: ZenGeometry): void {
  const { c, s } = f;
  const y = Math.floor(f.H / 2);
  const max = Math.max(0, g.room - 4);
  centered(c, g.cx, y - 1, "Nothing playing", "text", { bold: true, max });
  const how = `${keyHint(s, "focusLeft")} open the library to pick something`;
  centered(c, g.cx, y + 1, how, "text_dim", { max });
}

function drawStage(f: Frame, g: ZenGeometry, t: TrackInfo): void {
  const { c, s } = f;
  const beside = g.mode === "beside";
  c.hit({
    rect: { x: 0, y: 1, w: f.W, h: f.H - 2 },
    wheel: (dir) => nudgeVolume(s, -dir * VOLUME_STEP),
  });

  const max = Math.max(1, beside ? g.textW - 3 : g.room - 12);
  const tw = Math.min(max, Bun.stringWidth(t.title));
  const x = beside ? g.textX : Math.round(g.cx - (tw + 3) / 2);
  c.text(x, g.titleY, t.title, "text", { bold: true, max });
  heart(f, t, x + tw + 2, g.titleY);
  const sub = [artistsOf(t), t.album].filter(Boolean).join(" · ");
  if (beside) c.text(x, g.titleY + 1, sub, "text_dim", { max: g.textW });
  else centered(c, g.cx, g.titleY + 1, sub, "text_dim", { max: Math.max(1, g.room - 10) });

  drawLyrics(f, g, t);
  drawTransport(f, g, t);
  if (f.chrome > 0.02 && g.togglesY < f.H - 1) c.fade(f.chrome, f.row, () => drawToggles(f, g));
}

/** `lines` rows of lyrics around the current one, which moves up a row as the next is sung. */
function drawLyrics(f: Frame, g: ZenGeometry, t: TrackInfo): void {
  const { c, s, z } = f;
  const n = g.lines;
  if (!n) return;
  const beside = g.mode === "beside";
  const mid = Math.floor(n / 2);
  const put = (
    y: number,
    text: string,
    fg: Color,
    st: { bold?: boolean; italic?: boolean } = {},
  ) =>
    beside
      ? c.text(g.textX, y, text, fg, { ...st, max: g.textW })
      : centered(c, g.cx, y, text, fg, { ...st, max: g.textW });
  const l = s.d.lyrics?.trackId === t.id ? s.d.lyrics : null;
  if (!l?.lines?.length) {
    const words = l?.plain?.split("\n").filter((x) => x.trim());
    if (words?.length) {
      words.slice(0, n).forEach((line, i) => put(g.lyricsY + i, line, "text_dim"));
      return;
    }
    // Without lyrics the stage stays empty, but a layout made for them says why it is.
    const note = l?.instrumental
      ? `${s.glyphs.note}  instrumental  ${s.glyphs.note}`
      : !z.lyricsFocus
        ? ""
        : l
          ? "No lyrics for this track"
          : "looking for lyrics…";
    if (note) put(g.lyricsY + mid, note, "text_dim", { italic: true });
    return;
  }
  const { accent, text_dim } = c.theme;
  const shift = 1 - z.tweens.value("lyric");
  for (let r = -mid - 1; r <= mid + 1; r++) {
    const i = z.line + r;
    const line = l.lines[i];
    if (!line?.text) continue;
    const off = r + shift;
    const y = g.lyricsY + mid + Math.round(off);
    if (y < g.lyricsY || y >= g.lyricsY + n) continue;
    const d = Math.abs(off);
    const fg =
      d < 1
        ? mix(accent, text_dim, d)
        : faint(text_dim, f.row(y), Math.min(LYRICS_FADE, (d - 1) / Math.max(1, mid)));
    put(y, line.text, fg, { bold: d < 0.5 });
    c.hit({
      rect: { x: beside ? g.textX : Math.round(g.cx - g.textW / 2), y, w: g.textW, h: 1 },
      click: () => seekToLine(s, i),
    });
  }
}

/** `«  ▶  »  1:23 ━━━●─── 3:45   ▮▮▮▯▯ 60%` */
function drawTransport(f: Frame, g: ZenGeometry, t: TrackInfo): void {
  const { c, s, z } = f;
  const y = g.transportY;
  const width = Math.max(0, Math.min(g.room - 6, 78));
  let x = Math.round(g.cx - width / 2);
  const right = Math.round(g.cx + width / 2);
  x = button(f, "prev", x, y, prevIcon(s), "text") + 2;
  x = playButton(f, x, y) + 2;
  x = button(f, "next", x, y, nextIcon(s), "text") + 3;

  const { pos, dur, at } = progress(s, t);
  const times = width >= TIMES_MIN_COLS;
  const vol = width >= VOLUME_MIN_COLS;
  const elapsed = times ? fmtTime(pos) : "";
  const total = times ? fmtTime(dur) : "";
  if (elapsed) x += c.text(x, y, elapsed, "text") + 1;
  const after = (total ? Bun.stringWidth(total) + 1 : 0) + (vol ? VOLUME_BARS + 8 : 0);
  const bw = right - x - after;
  if (bw > 0) {
    drawBar(c, x, y, bw, at);
    c.hit({ id: "seek", ...seekTarget(s, { x, y, w: bw, h: 1 }) });
    const drag = s.ui.dragSeek;
    if (drag !== null || z.hover?.id === "seek") {
      const frac = drag ?? Math.max(0, Math.min(1, (z.hover!.x - x) / Math.max(1, bw - 1)));
      const tip = ` ${fmtTime(frac * dur)} `;
      const tx = x + Math.round(frac * (bw - 1)) - Math.floor(tip.length / 2);
      c.text(Math.max(0, Math.min(f.W - tip.length, tx)), y - 1, tip, "bg", { bg: "text" });
    }
    x += bw + 1;
  }
  if (total) x += c.text(x, y, total, "text_dim");
  if (vol) {
    const p = s.d.player!;
    volume(f, x + 2, y, p.muted ? "muted" : `${p.volume}%`);
  }
}

/** Done part thick, the rest thin: readable without colour. */
function drawBar(c: Canvas, x: number, y: number, w: number, at: number): void {
  const knob = Math.max(0, Math.min(w - 1, Math.floor(w * at)));
  c.text(x, y, LITERAL.rule.repeat(knob), "bar_done");
  c.text(x + knob, y, LITERAL.knob, "text");
  c.text(x + knob + 1, y, LITERAL.hline.repeat(w - knob - 1), "bar_todo");
}

function drawToggles(f: Frame, g: ZenGeometry): void {
  const { s, z } = f;
  const p = s.d.player!;
  const gl = s.glyphs;
  const items: { id: Control; icon: string; label: string; on: boolean }[] = [
    { id: "shuffle", icon: gl.shuffle, label: "shuffle", on: p.shuffle },
    { id: "repeat", icon: gl.repeat, label: `repeat ${p.repeat}`, on: p.repeat !== "off" },
    { id: "lyrics", icon: gl.note, label: "lyrics", on: z.lyricsFocus },
    { id: "upnext", icon: gl.lists, label: "up next", on: z.upNextOpen },
    { id: "details", icon: "i", label: "details", on: z.details },
  ];
  const size = (labels: boolean, gap: number) =>
    items.reduce((n, it) => n + Bun.stringWidth(labels ? `${it.icon} ${it.label}` : it.icon), 0) +
    gap * (items.length - 1);
  const room = g.room - 2;
  const labels = size(true, 2) <= room;
  const gap = !labels ? 3 : size(true, 4) <= room ? 4 : 2;
  let x = Math.round(g.cx - size(labels, gap) / 2);
  for (const it of items) {
    const text = labels ? `${it.icon} ${it.label}` : it.icon;
    x = button(f, it.id, x, g.togglesY, text, it.on ? "accent" : "text_dim", it.on) + gap;
  }
}

/** Handles in the top corners, hints and status chips on the last row, between the panels (`left`, `right` cells). */
function drawChrome(f: Frame, dock: number, left: number, right: number): void {
  const { c, s, z, W, H } = f;
  const handle = (id: string, x: number, text: string, open: () => void) => {
    const on = z.hover?.id === id;
    const draw = () => c.text(x, 0, text, on ? "accent" : "text_dim", { underline: on });
    // Pointing at a handle shows it even while it is hidden.
    if (on) draw();
    else if (f.chrome > 0.02) c.fade(f.chrome, f.row, draw);
    c.hit({ id, rect: { x: x - 1, y: 0, w: Bun.stringWidth(text) + 2, h: 1 }, click: open });
  };
  if (!z.drawerOpen) handle("drawer", 2, `${s.glyphs.gt} library`, () => z.openDrawer());
  if (dock >= 0.5) return;
  if (!z.upNextOpen) {
    const text = `up next ${s.glyphs.lt}`;
    handle("panel", W - 2 - Bun.stringWidth(text), text, () => z.openUpNext());
  }
  if (f.chrome <= 0.02) return;
  c.fade(f.chrome, f.row, () => {
    const downloads = s.d.downloads
      ? s.d.downloads.counts.running + s.d.downloads.counts.queued
      : 0;
    const chips = [networkBadge(s)?.text, downloads ? `${s.glyphs.dl} ${downloads}` : null];
    // On a narrow screen the hints matter more than the accounts.
    if (W - left - right >= FULL_HINTS_COLS)
      chips.push(
        serviceChip(s, "spotify", "Spotify", "spot").text,
        serviceChip(s, "ytmusic", "YT Music", "ytm").text,
        discordChip(s).text,
      );
    const text = chips.filter(Boolean).join("  ");
    const end = W - 2 - right;
    const x = c.textR(end, H - 1, text, "text_dim");
    if (text)
      c.hit({
        rect: { x, y: H - 1, w: end - x, h: 1 },
        click: () => s.goView({ id: "accounts", arg: "" }),
      });
    const room = Math.max(0, x - 4 - left);
    c.text(2 + left, H - 1, hints(f, "stage", room), "text_dim", { max: room });
  });
}

// ── view and dock ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The open view, `shift` columns right of its place while it slides; `ready` once it takes the mouse. */
function drawView(f: Frame, shift: number, ready: boolean): void {
  const { c, s, z } = f;
  const def = s.view();
  const ctx = s.ctx();
  const L = listLayout(s);
  const dx = 3 + shift - L.inner.x;
  for (const r of [L.inner, L.list, ...(L.head ? [L.head] : [])]) r.x += dx;
  const { x, w } = L.inner;
  if (ready) {
    const scroll = (dir: -1 | 1) => {
      if (def.kind === "custom") def.onAction?.(dir < 0 ? "up" : "down", WHEEL_ROWS, ctx);
      else moveBy(s, dir * WHEEL_ROWS, false);
    };
    c.hit({ rect: { x: 0, y: 1, w: f.W, h: f.H - DOCK_ROWS - 1 }, wheel: scroll });
  }
  const tw = c.text(x, 1, def.title(ctx), "accent", { bold: true, max: w });
  const foot = def.foot?.(ctx);
  if (foot) c.text(x + tw + 3, 1, foot, "text_dim", { max: Math.max(0, w - tw - 3) });
  const sub = def.sub?.(ctx);
  if (sub) c.text(x, 2, sub, "text_dim", { max: w });

  // Rows may colour the cell on either side of their text (the selection's rounded ends).
  c.clip({ x: x - 2, y: 0, w: w + 4, h: L.inner.y + L.inner.h }, () => {
    if (L.head && def.head) def.head.draw(c, L.head, ctx);
    if (def.kind === "custom") def.draw?.(c, L.list, ctx);
    else drawList(c, s, L);
    if (L.detailY !== null) drawDetail(c, L, Math.min(w, 60));
    if (L.filterY !== null) drawFilterLine(c, s, x, L.filterY, w);
  });
  if (!ready) c.hits.length = 0;
  else if (z.drawerOpen)
    // Under an open drawer a click only comes back to the view.
    c.hit({
      rect: { x: 0, y: 1, w: f.W, h: f.H - DOCK_ROWS - 1 },
      click: () => z.closeDrawer(),
      wheel: () => {},
    });
}

/** The player under a view: a progress line and three rows. `left`: columns an open drawer takes. */
function drawDock(f: Frame, y0: number, left: number, cellRatio: number): void {
  const { c, s, z, W, H, track: t } = f;
  if (y0 >= H) return;
  for (let y = y0 + 1; y < Math.min(H, y0 + DOCK_ROWS); y++)
    c.fill(0, y, W, 1, sheet(f.row(y), f.light));
  c.hit({ id: "dock", rect: { x: 0, y: y0 + 1, w: W, h: 3 }, click: () => z.toStage() });
  if (!t) {
    c.text(2 + left, y0 + 2, "Nothing playing", "text_dim");
    return;
  }
  const { pos, dur, at } = progress(s, t);
  const done = Math.floor(W * at);
  c.text(0, y0, LITERAL.rule.repeat(done), "bar_done");
  c.text(done, y0, LITERAL.hline.repeat(W - done), "bar_todo");
  c.hit({ id: "seek", ...seekTarget(s, { x: 0, y: y0, w: W, h: 1 }) });

  const x = left + (s.config.ui.show_art ? 4 + Math.round(3 * cellRatio) : 2);
  // Controls on the right give way to the title on a narrow screen (or beside an open drawer).
  const controls = W - DOCK_CONTROLS - x >= DOCK_TEXT;
  const end = controls ? W - DOCK_CONTROLS - 2 : W - 2;
  const lyrics = controls && W >= DOCK_LYRICS_COLS;
  const tw = lyrics
    ? Math.max(DOCK_TEXT, Math.floor(W * 0.3) - x + 4)
    : Math.max(1, Math.min(end - x, Math.max(DOCK_TEXT, W - DOCK_CONTROLS - x - 2)));
  const title = c.text(x, y0 + 1, t.title, "text", { bold: true, max: Math.max(1, tw - 2) });
  heart(f, t, x + title + 1, y0 + 1);
  c.text(x, y0 + 2, artistsOf(t), "text_dim", { max: tw });
  c.fade(
    Math.max(0.55, f.chrome),
    (y) => sheet(f.row(y), f.light),
    () =>
      c.text(x, y0 + 3, hints(f, "browse", W - x - 18), "text_dim", {
        max: Math.max(0, W - x - 18),
      }),
  );
  if (lyrics) dockLyrics(f, Math.max(Math.floor(W * 0.36), x + tw + 2), y0 + 1, end);
  const back = `now playing ${s.glyphs.gt}`;
  const bx = W - 2 - Bun.stringWidth(back);
  if (bx > x) {
    const on = z.hover?.id === "dock";
    c.text(bx, y0 + 3, back, on ? "accent" : "text_dim", { underline: on });
  }
  if (!controls) return;
  let cx = W - DOCK_CONTROLS;
  cx = button(f, "prev", cx, y0 + 1, prevIcon(s), "text") + 3;
  cx = playButton(f, cx, y0 + 1) + 3;
  button(f, "next", cx, y0 + 1, nextIcon(s), "text");
  c.text(W - DOCK_CONTROLS, y0 + 2, `${fmtTime(pos)} / ${fmtTime(dur)}`, "text_dim");
  const p = s.d.player!;
  volume(f, W - 11, y0 + 2, p.muted ? "mute" : `${p.volume}%`);
}

/** The line being sung and the next one. */
function dockLyrics(f: Frame, x: number, y: number, end: number): void {
  const { c, s, z, track } = f;
  const l = s.d.lyrics?.trackId === track?.id ? s.d.lyrics : null;
  const max = Math.min(Math.floor(f.W * 0.3), end - x);
  if (!l || max < 8) return;
  if (l.instrumental && !l.lines?.length) {
    c.text(x, y, `${s.glyphs.note} instrumental`, "text_dim", { italic: true, max });
    return;
  }
  const cur = l.lines?.[z.line];
  const next = l.lines?.[z.line + 1];
  const fg = mix(c.theme.text_dim, c.theme.accent, z.tweens.value("lyric"));
  if (cur?.text) c.text(x, y, cur.text, fg, { bold: true, max });
  if (next?.text) c.text(x, y + 1, next.text, "text_dim", { max });
}

// ── panels ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One line of a panel's list. `item` is what the cursor counts; the rest is headings and gaps. */
interface PanelRow {
  item?: number;
  selectable: boolean;
  draw?: (y: number, selected: boolean) => void;
  click?: Pick<Hit, "click" | "dblclick">;
}

/** A panel: its sheet, a shadow at its inner edge, a heading, a list scrolled to the cursor, and a hint. */
function drawPanel(
  f: Frame,
  o: {
    x: number;
    w: number;
    shadowX: number;
    alpha: number;
    rows: PanelRow[];
    cursor: number;
    top: number;
    focused: boolean;
    foot: string;
    head: (y: number) => void;
    wheel: (dir: -1 | 1) => void;
  },
): number {
  const { c, H } = f;
  const y0 = 3;
  const h = Math.max(0, H - 2 - y0);
  const at = Math.max(
    0,
    o.rows.findIndex((r) => r.item === o.cursor),
  );
  const view = { cur: at, top: o.top, anchor: null };
  keepVisible(view, h, o.rows.length);
  c.fade(Math.min(1, o.alpha * 1.4), f.row, () => {
    for (let y = 0; y < H; y++) {
      c.fill(o.x, y, o.w, 1, sheet(f.row(y), f.light));
      c.fill(o.shadowX, y, 1, 1, mix(f.row(y), "#000000", 0.18));
    }
    c.hit({ rect: { x: o.x, y: 0, w: o.w, h: H }, click: () => {}, wheel: o.wheel });
    o.head(1);
    o.rows.slice(view.top, view.top + h).forEach((r, i) => {
      const y = y0 + i;
      const selected = o.focused && r.item === o.cursor && r.selectable;
      if (selected) {
        c.fill(o.x + 1, y, o.w - 2, 1, "sel_bg");
        c.text(o.x, y, "▐", "sel_bg");
        c.text(o.x + o.w - 1, y, "▌", "sel_bg");
      }
      r.draw?.(y, selected);
      if (r.click) c.hit({ rect: { x: o.x, y, w: o.w, h: 1 }, ...r.click, wheel: o.wheel });
    });
    c.text(o.x + 2, H - 2, o.foot, "text_dim", { max: o.w - 4 });
  });
  return view.top;
}

function drawDrawer(f: Frame, left: number): void {
  const { c, s, z, W } = f;
  const w = drawerWidth(W);
  const x = left - w;
  const items = z.drawerItems();
  const here = z.scene === "browse" ? s.ui.view : null;
  const filtering = z.drawerFilter !== "" || s.ui.insert === "drawer";
  const rows = items.map((it, i): PanelRow => {
    const open = () => {
      z.drawerIdx = i;
      z.openDrawerItem(i);
    };
    const row: PanelRow = { item: i, selectable: selectableItem(it) };
    if (it.kind === "sep") return row;
    if (row.selectable) row.click = { click: open };
    const current =
      it.kind !== "classic" && here !== null && it.view?.id === here.id && it.view.arg === here.arg;
    row.draw = (y, selected) => {
      const base: Color = selected ? "sel_text" : current ? "accent" : "text";
      if (it.kind === "header") {
        c.text(x + 2, y, it.label.toUpperCase(), selected ? "sel_text" : "text_dim", {
          bold: true,
          max: w - 4,
        });
        return;
      }
      const indent = it.kind === "playlist" ? 2 : 0;
      const quiet: Color = selected ? "sel_text" : "text_dim";
      c.text(x + 2 + indent, y, it.icon, current && !selected ? "accent" : quiet);
      const right = it.kind === "classic" ? (keyFor(s, "ui.zen") ?? "") : (it.right ?? "");
      const rw = Bun.stringWidth(right);
      c.text(x + 4 + indent, y, it.label, base, {
        bold: current,
        max: Math.max(0, w - 7 - indent - rw),
      });
      if (rw) c.text(x + w - 2 - rw, y, right, quiet);
    };
    return row;
  });
  z.drawerTop = drawPanel(f, {
    x,
    w,
    shadowX: x + w,
    alpha: z.tweens.value("drawer"),
    rows,
    cursor: z.drawerIdx,
    top: z.drawerTop,
    focused: z.focus === "drawer",
    foot: `↵ open  ${keyHint(s, "focusRight")} close`,
    head: (y) => {
      const at = x + 3 + c.text(x + 2, y, filtering ? "/" : "wv", "accent", { bold: true });
      if (!filtering) c.text(at, y, "library", "text_dim");
      else {
        const tw = c.text(at, y, z.drawerFilter, "text", { max: w - 6 });
        if (s.ui.insert === "drawer") c.text(at + tw, y, LITERAL.cursor, "accent");
      }
    },
    wheel: (dir) => z.moveDrawer(dir),
  });
  if (!items.length) c.text(x + 2, 3, "No matches", "text_dim", { italic: true });
}

function drawUpNext(f: Frame, x: number): void {
  const { c, s, z, W } = f;
  const w = upNextWidth(W);
  const items = z.upNext();
  const isAuto = (it: UpNextItem) => "autoplay" in it.data;
  const queued = items.filter((it) => !isAuto(it)).length;
  const rows: PanelRow[] = [];
  items.forEach((it, i) => {
    const auto = isAuto(it);
    if (auto && i === queued) {
      if (i > 0) rows.push({ selectable: false });
      const from = s.d.queue?.autoplay.source;
      rows.push({
        selectable: false,
        draw: (y) =>
          void c.text(x + 2, y, `autoplay${from ? ` · ${from}` : ""}`.toUpperCase(), "text_dim", {
            bold: true,
            max: w - 4,
          }),
      });
    }
    rows.push({
      item: i,
      selectable: true,
      draw: (y, selected) => {
        const quiet: Color = selected ? "sel_text" : "text_dim";
        c.text(x + 2, y, auto ? "+" : padL(i + 1, 2), quiet);
        c.text(x + 5, y, it.track.title, selected ? "sel_text" : "text", { max: w - 13 });
        c.text(x + w - 7, y, padL(fmtTime(it.track.durationMs), 5), quiet);
      },
      click: {
        click: () => {
          z.upIdx = i;
        },
        dblclick: () => z.playUpNext(i),
      },
    });
  });
  if (!items.length)
    rows.push({
      selectable: false,
      draw: (y) => void c.text(x + 2, y, "Nothing after this one", "text_dim", { italic: true }),
    });
  z.upTop = drawPanel(f, {
    x,
    w,
    shadowX: x - 1,
    alpha: z.tweens.value("upnext"),
    rows,
    cursor: z.upIdx,
    top: z.upTop,
    focused: z.focus === "upnext",
    foot: `↵ play  ${keyHint(s, "focusLeft")} close`,
    head: (y) => {
      const at = x + 4 + c.text(x + 2, y, "Up next", "accent", { bold: true });
      c.text(at, y, `${queued} in queue`, "text_dim", { max: w - 13 });
    },
    wheel: (dir) => z.moveUpNext(dir),
  });
}

function drawDetails(f: Frame, t: TrackInfo): void {
  const { c, s, W } = f;
  const p = s.d.player!;
  const l = s.d.lyrics?.trackId === t.id ? s.d.lyrics : null;
  const lyrics = !l
    ? "looking…"
    : l.instrumental
      ? "instrumental"
      : l.source
        ? `${l.source === "lrclib" ? "LRCLIB" : "YouTube Music"} · ${l.lines ? "synced" : "plain"}`
        : "none";
  const discord = s.d.discord;
  const lines: [string, string][] = [
    ["Source", sourceText(s)],
    [
      "Match",
      `${matchText(s, t)}${t.flagged ? ` · low, review with ${keyFor(s, "fixMatch")}` : ""}`,
    ],
    ["Album", t.album ? `${t.album}${t.year ? ` (${t.year})` : ""}` : "none"],
    [
      "Engine",
      `${ENGINE_NAME[p.engine]}${p.engine === "mpv" ? ` · ${s.config.playback.normalize}` : ""}`,
    ],
    ["Lyrics", lyrics],
    ["Links", t.services.map((x) => SERVICE_LABEL[x]).join(" · ") || "local only"],
    [
      "Discord",
      !discord || discord.state === "off"
        ? "off"
        : discord.state === "private"
          ? "private"
          : discord.activity
            ? "showing"
            : "hidden",
    ],
  ];
  const w = Math.min(46, W - 4);
  const r = { x: W - w - 2, y: 2, w, h: lines.length + 3 };
  overlayBox(c, r, `Details · ${keyHint(s, "toggleInfo")}`);
  c.hit({ rect: r, click: () => {}, wheel: () => {} });
  lines.forEach(([label, value], i) => {
    c.text(r.x + 2, r.y + 2 + i, label, "text_dim");
    c.text(r.x + 11, r.y + 2 + i, value, "text", { max: w - 13 });
  });
}

/** Every mode but NORMAL, a pending key sequence, or what an unbound key does: on the row above the dock. */
function drawMode(f: Frame, y: number): void {
  const { c, s, W } = f;
  const es = s.engineState;
  const pending = `${es.count ? ` ${es.count}` : ""}${es.pending.length ? ` ${displaySeq(es.pending)}…` : ""}`;
  const hint = es.hint ?? s.ui.hint;
  if (s.mode === "NORMAL" && !pending && !hint) return;
  c.fill(0, y, W, 1, f.row(y));
  let x = 2;
  if (s.mode !== "NORMAL" || pending)
    x +=
      1 +
      c.text(x, y, ` ${s.mode}${pending} `, "accent_text", {
        bg: MODE_BG[s.mode] ?? "accent",
        bold: true,
      });
  const text = hint ?? (s.mode === "NORMAL" ? "" : hintText(s));
  c.text(x, y, text, hint ? "warn" : "text_dim", { max: Math.max(0, W - x - 2) });
}
