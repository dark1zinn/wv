import type { LyricsView, TrackInfo } from "../../ipc/protocol.ts";
import { ENGINE_NAME } from "../../cli/format.ts";
import { hslHex } from "../../core/color.ts";
import { runShared, seekToLine } from "../store/actions.ts";
import { artistsOf, SOURCE_LABEL, type Store } from "../store/index.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { contrastRatio } from "../theme/themes.ts";
import { isLowConfidence } from "../views/tracks.ts";
import type { Canvas, Color, Rect } from "./canvas.ts";

/**
 * Right ("Now playing") pane: art box, track info, match confidence and synced lyrics.
 * The art manager (`images/art.ts`) draws the art; the coloured initials block shows while it loads, when a track has
 * no art, and with images off. `ui.show_art = false` drops the art box: the info starts at the top.
 */

/** Terminal cells are about twice as tall as wide. */
const CELL_RATIO = 2;
/** Album hues: a cover's stand-in and an album's glyph take one by id. */
export const HUES = [195, 28, 285, 330, 170, 215, 12, 48];

/** A stable album colour from its name (the art fallback); dark enough for white initials at 7:1. */
export function albumColor(album: string): `#${string}` {
  let h = 0;
  for (const ch of album) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return hslHex(HUES[h % HUES.length]!, 0.55, 0.25);
}

/** Up to three initials of the album's words. */
export function initials(album: string): string {
  return album
    .split(/\s+/)
    .filter((w) => /^[\p{L}\p{N}]/u.test(w))
    .slice(0, 3)
    .map((w) => [...w][0]!.toUpperCase())
    .join("");
}

/** What stands in for a cover: a block in the art's colour (or the album's own) with the album's initials. */
export function drawInitials(
  c: Canvas,
  s: Store,
  r: Rect,
  t: TrackInfo,
  color: `#${string}` | null,
): void {
  const album = t.album ?? t.title;
  const fill = s.theme.mono ? (s.theme.border as `#${string}`) : (color ?? albumColor(album));
  c.fill(r.x, r.y, r.w, r.h, fill);
  const ini = initials(album);
  // The art's own colour may be light: the initials take whichever of white and black reads better on it.
  const ink =
    contrastRatio("#ffffff", fill) >= contrastRatio("#000000", fill) ? "#ffffff" : "#000000";
  const w = Bun.stringWidth(ini);
  if (w <= r.w)
    c.text(r.x + Math.floor((r.w - w) / 2), r.y + Math.floor(r.h / 2), ini, ink, {
      bold: true,
      bg: fill,
    });
}

/** How sure the match behind the audio is: `local file`, `match 0.93`, or the Spotify engine. */
export function matchText(s: Store, t: TrackInfo): string {
  // A YouTube match confidence says nothing about what Spotify plays: show the engine instead.
  if (t.source === "spotify") return ENGINE_NAME[s.d.player?.engine ?? "spotify-connect"];
  if (t.local) return "local file";
  return t.confidence !== null ? `match ${t.confidence.toFixed(2)}` : "linked";
}

/** Index of the current synced line at `posMs` (offset applied), or -1 before the first. */
export function currentLine(l: LyricsView, posMs: number): number {
  const lines = l.lines;
  if (!lines) return -1;
  const t = posMs + l.offsetMs;
  let cur = -1;
  for (let i = 0; i < lines.length && lines[i]!.atMs <= t; i++) cur = i;
  return cur;
}

export function drawRight(c: Canvas, s: Store): void {
  const g = s.geo();
  if (g.RW === 0) return;
  const focused = s.ui.focus === "right";
  const box = { x: g.right.x, y: g.bodyY, w: g.right.w, h: g.bodyH };
  c.box(box, { heavy: focused, color: focused ? "accent" : "border" });
  c.text(box.x + 2, box.y, " Now playing ", focused ? "accent" : "text", { bold: true });
  // A double-click does what Enter does in this pane.
  c.hit({
    rect: box,
    click: () => (s.ui.focus = "right"),
    dblclick: () => runShared(s, "lyrics"),
  });
  const x = box.x + 2;
  const iw = box.w - 4;
  let y = box.y + 1;
  const bottom = box.y + box.h - 1;
  const t = s.d.player?.track;
  if (!t) {
    c.text(x, y + 1, "Nothing playing yet.", "text_dim", { italic: true, max: iw });
    c.text(x, y + 2, "Pick a track and press Enter.", "text_dim", { max: iw });
    return;
  }

  const ar = s.config.ui.show_art ? Math.min(Math.round(iw / CELL_RATIO), box.h - 14) : 0;
  if (ar >= 5) {
    const ac = Math.min(iw, Math.round(ar * CELL_RATIO));
    const ax = x + Math.floor((iw - ac) / 2);
    const top = y;
    const slot = { x: ax, y: top, w: ac, h: ar };
    s.art.draw(c, slot, t, (color) => drawInitials(c, s, slot, t, color));
    y += ar + 1;
  }
  const line = (text: string, fg: Color, st = {}) => {
    if (y < bottom) c.text(x, y, text, fg, { max: iw, ...st });
    y++;
  };
  line(t.title, "text", { bold: true });
  line(artistsOf(t), "accent");
  line([t.album, t.year].filter((v) => v !== null && v !== "").join(" · "), "text_dim");
  if (y < bottom) {
    const text = `${SOURCE_LABEL[t.source]} · ${matchText(s, t)}`;
    const w = c.text(x, y, text, "text_dim", { max: iw });
    if (t.source !== "spotify" && isLowConfidence(t)) c.text(x + w + 1, y, s.glyphs.warn, "warn");
  }
  y += 2;
  if (y >= bottom) return;
  c.text(
    x,
    y,
    `${LITERAL.hline.repeat(2)} Lyrics ${LITERAL.hline.repeat(Math.max(0, iw - 10))}`,
    "text_dim",
  );
  y++;
  const avail = bottom - y;
  const l = s.d.lyrics;
  if (!l || l.trackId !== t.id) {
    line("looking for lyrics…", "text_dim", { italic: true });
    return;
  }
  if (l.instrumental) {
    line("♪ instrumental ♪", "text_dim");
    return;
  }
  if (!l.lines) {
    if (!l.plain) {
      line("No lyrics found", "text_dim", { italic: true });
      return;
    }
    for (const p of l.plain.split("\n").slice(0, avail)) line(p, "text_dim");
    return;
  }
  const cur = currentLine(l, s.position());
  const start = Math.max(0, Math.min(cur - 1, l.lines.length - avail));
  for (let i = start; i < Math.min(l.lines.length, start + avail); i++) {
    const on = i === cur;
    c.hit({ rect: { x, y, w: iw, h: 1 }, click: () => seekToLine(s, i) });
    line(`${on ? "› " : "  "}${l.lines[i]!.text}`, on ? "accent" : "text_dim", { bold: on });
  }
}
