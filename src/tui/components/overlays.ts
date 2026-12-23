import { displaySeq } from "../keymap/index.ts";
import { helpRows } from "../store/help.ts";
import type { Store } from "../store/index.ts";
import { runCommand, scrollHelp } from "../store/input.ts";
import { paletteItems } from "../store/palette.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { pad, wrapWords } from "../text.ts";
import type { Canvas, Rect } from "./canvas.ts";

/** Overlays (DemoSpec §4): which-key, toasts, help, dialogs, palette — drawn in that order, topmost last. */

/** Surface fill, heavy accent border (a thin quiet one in Zen) and ` {title} `. */
export function overlayBox(c: Canvas, r: Rect, title: string): void {
  c.fill(r.x, r.y, r.w, r.h, "surface");
  c.box(r, { heavy: !c.soft, color: c.soft ? "border" : "accent", bg: "surface" });
  c.text(r.x + 2, r.y, ` ${title} `, "accent", { bold: true, bg: "surface", max: r.w - 4 });
}

/**
 * Modal overlays take every click: nothing underneath reacts (fixes the demo's click-through, §12.7). `outside` is
 * what a click beside the overlay does; dialogs ignore it, a stray click must not throw away what they hold.
 */
function blockAll(c: Canvas, outside: () => void = () => {}): void {
  c.hit({ rect: { x: 0, y: 0, w: c.W, h: c.H }, click: outside, wheel: () => {} });
}

export function drawWhichKey(c: Canvas, s: Store): void {
  const wk = s.engineState.whichKey;
  if (!wk) return;
  const g = s.geo();
  const w = Math.min(44, g.W - 4);
  const h = Math.min(wk.items.length + 2, g.bodyH - 2);
  if (h < 3) return;
  const r = { x: g.W - w - 2, y: g.npY - h, w, h };
  overlayBox(c, r, `${displaySeq(wk.prefix)} — ${wk.name}`);
  c.hit({ rect: r, click: () => {} });
  wk.items.slice(0, h - 2).forEach((it, i) => {
    const y = r.y + 1 + i;
    c.text(r.x + 2, y, pad(displaySeq([it.key]), 7), "accent2", { bold: true, bg: "surface" });
    c.text(r.x + 9, y, it.label, "text", { max: w - 11, bg: "surface" });
    c.hit({ rect: { x: r.x + 1, y, w: w - 2, h: 1 }, click: () => s.key(it.key) });
  });
}

export function drawToasts(c: Canvas, s: Store): void {
  const g = s.geo();
  const w = Math.min(42, g.W - 6);
  if (w < 8) return;
  const x = g.W - w - 2;
  let y = g.bodyY + 1;
  for (const t of s.visibleToasts()) {
    const lines = wrapWords(t.text, w - 4);
    const r = { x, y, w, h: lines.length + 2 };
    if (r.y + r.h > g.npY) break;
    const color = t.level === "error" ? "err" : t.level === "warn" ? "warn" : "accent";
    c.fill(r.x, r.y, r.w, r.h, "surface");
    c.box(r, { heavy: false, color, bg: "surface" });
    const word = t.level === "error" ? "error" : t.level === "warn" ? "warning" : "";
    // Toasts that stay (errors, ones waiting for Enter) say how they go away.
    const tag = !word
      ? ""
      : t.level === "error" || t.action
        ? ` ${word} · Esc to dismiss `
        : ` ${word} `;
    if (tag) c.text(r.x + 2, r.y, tag, color, { bold: true, bg: "surface", max: w - 4 });
    lines.forEach((l, i) => c.text(r.x + 2, r.y + 1 + i, l, "text", { bg: "surface" }));
    c.hit({ rect: r, click: () => s.clickToast(t) });
    y += r.h;
  }
}

export function drawHelp(c: Canvas, s: Store): void {
  const o = s.ui.overlay;
  if (o?.kind !== "help") return;
  blockAll(c, () => s.closeOverlay());
  const w = Math.min(86, c.W - 4);
  const h = Math.min(c.H - 4, 34);
  if (h < 5 || w < 20) return;
  const r = { x: Math.floor((c.W - w) / 2), y: 1, w, h };
  c.hit({ rect: r, click: () => {}, wheel: (dir) => scrollHelp(s, dir * 3) });
  overlayBox(c, r, `Help · keymap: ${s.engine.keymap} · j/k scroll · / search · Esc close`);
  const rows = helpRows(s, o.query);
  const searching = o.typing || o.query !== "";
  const per = h - 3 - (searching ? 1 : 0);
  const colW = Math.floor((w - 4) / 2);
  for (let col = 0; col < 2; col++) {
    const cx = r.x + 2 + col * colW;
    for (let i = 0; i < per; i++) {
      const row = rows[o.scroll + col * per + i];
      if (!row) break;
      const y = r.y + 1 + i;
      // 9 cells and a gap: `Shift-Down` must not run into its description.
      c.text(cx, y, pad(row.keys, 9), "accent2", { bold: true, bg: "surface" });
      c.text(cx + 10, y, row.desc, "text", { max: colW - 12, bg: "surface" });
    }
  }
  if (searching) {
    const y = r.y + h - 2;
    c.text(r.x + 2, y, "/", "accent", { bold: true, bg: "surface" });
    const tw = c.text(r.x + 4, y, o.query, "text", { bg: "surface", max: w - 8 });
    if (o.typing) c.text(r.x + 4 + tw, y, LITERAL.cursor, "accent", { bg: "surface" });
  }
  const shown = Math.min(rows.length, o.scroll + per * 2);
  const foot = rows.length
    ? ` ${o.scroll + 1}–${shown} of ${rows.length} `
    : ` no keys match “${o.query}” `;
  c.text(r.x + 2, r.y + h - 1, foot, "text_dim", { bg: "surface" });
}

export function drawDialog(c: Canvas, s: Store): void {
  const o = s.ui.overlay;
  if (o?.kind !== "dialog") return;
  blockAll(c);
  const { w, h, y } = o.dialog.size(c.W, c.H);
  if (w < 4 || h < 3) return;
  const r = { x: Math.floor((c.W - w) / 2), y: y ?? 3, w, h };
  overlayBox(c, r, o.dialog.title);
  o.dialog.draw(c, r, s);
}

export function drawPalette(c: Canvas, s: Store): void {
  const o = s.ui.overlay;
  if (o?.kind !== "palette") return;
  blockAll(c, () => s.closeOverlay());
  const items = paletteItems(s, o.query);
  const w = Math.min(72, c.W - 6);
  const want = Math.min(Math.max(items.length, 1), 12) + 4;
  // Three rows down when it fits; on short screens higher up and shorter, never over the mode line.
  const y = Math.max(0, Math.min(3, c.H - 1 - want));
  const h = Math.min(want, c.H - 1 - y);
  const shown = h - 4;
  if (w < 20 || shown < 1) return;
  const r = { x: Math.floor((c.W - w) / 2), y, w, h };
  c.hit({
    rect: r,
    click: () => {},
    wheel: (dir) => {
      o.sel = Math.max(0, Math.min(o.sel + dir, items.length - 1));
    },
  });
  const plain = s.engine.keymap === "default";
  overlayBox(c, r, plain ? "Command palette" : "Command");
  const surf = { bg: "surface" as const };
  c.text(r.x + 2, r.y + 1, plain ? ">" : ":", "accent", { bold: true, ...surf });
  const qw = c.text(r.x + 4, r.y + 1, o.query, "text", { max: w - 7, ...surf });
  c.text(r.x + 4 + qw, r.y + 1, LITERAL.cursor, "accent", surf);
  c.text(r.x + 1, r.y + 2, LITERAL.hline.repeat(w - 2), "border", surf);
  if (!items.length) {
    c.text(r.x + 4, r.y + 3, "No matching commands", "text_dim", { italic: true, ...surf });
    return;
  }
  const top = Math.max(0, o.sel - shown + 1);
  items.slice(top, top + shown).forEach((it, k) => {
    const i = top + k;
    const y = r.y + 3 + k;
    const on = i === o.sel;
    const bg = on ? "sel_bg" : "surface";
    if (on) {
      c.fill(r.x + 1, y, w - 2, 1, "sel_bg");
      c.text(r.x + 2, y, s.glyphs.bar, "sel_text", { bg });
    }
    c.text(r.x + 4, y, it.cmd.label, on ? "sel_text" : "text", { bold: on, bg, max: w - 20 });
    if (it.keys) c.textR(r.x + w - 2, y, it.keys, on ? "sel_text" : "text_dim", { bg });
    c.hit({
      rect: { x: r.x + 1, y, w: w - 2, h: 1 },
      click: () => {
        o.sel = i;
      },
      dblclick: () => {
        s.closeOverlay();
        runCommand(s, it.cmd);
      },
    });
  });
}
