import type { LyricsView } from "../../ipc/protocol.ts";
import type { Canvas, Color, Rect } from "../components/canvas.ts";
import { currentLine } from "../components/right.ts";
import { seekToLine } from "../store/actions.ts";
import { artistsOf, type Store } from "../store/index.ts";
import type { ViewCtx, ViewDef } from "./types.ts";

/**
 * Lyrics, full screen (DemoSpec §3.10): the playing track's lyrics from the store. Synced lyrics keep the current
 * line centred (`› line`, accent), the two lines on each side in the text colour and the rest dim; plain lyrics are
 * static centred text (↑/↓ scroll them). The offset (palette or the right pane's ↑/↓) shows in the header.
 */

const SOURCE: Record<NonNullable<LyricsView["source"]>, string> = {
  lrclib: "LRCLIB",
  ytmusic: "YouTube Music",
};

/** One synced row: what row `row` of the window shows when line `cur` is current in the middle row `mid`. */
export function syncedRow(
  l: LyricsView,
  cur: number,
  row: number,
  mid: number,
): { text: string; fg: Color; bold: boolean } | null {
  const k = cur + (row - mid);
  const line = l.lines?.[k];
  if (!line) return null;
  if (k === cur) return { text: `› ${line.text}`, fg: "accent", bold: true };
  return { text: `  ${line.text}`, fg: Math.abs(k - cur) <= 2 ? "text" : "text_dim", bold: false };
}

const scroll = (s: Store) => s.viewState("lyrics", () => ({ trackId: -1, top: 0 }));

function centered(
  c: Canvas,
  r: Rect,
  y: number,
  text: string,
  fg: Color,
  bold = false,
  italic = false,
) {
  const w = Math.min(Bun.stringWidth(text), r.w);
  c.text(r.x + Math.floor((r.w - w) / 2), y, text, fg, { bold, italic, max: r.w });
}

function draw(c: Canvas, r: Rect, { store }: ViewCtx): void {
  const t = store.d.player?.track;
  if (!t) {
    c.text(r.x, r.y + 1, "Nothing playing", "text_dim", { italic: true, max: r.w });
    return;
  }
  c.text(r.x, r.y, `${t.title} — ${artistsOf(t)}`, "text", { bold: true, max: r.w });
  const l = store.d.lyrics;
  const source = l?.source ? ` · ${SOURCE[l.source]}` : "";
  const mid = r.y + 2 + Math.floor((r.h - 2) / 2);
  if (!l || l.trackId !== t.id) {
    centered(c, r, mid, "looking for lyrics…", "text_dim", false, true);
    return;
  }
  if (l.lines?.length) {
    c.text(
      r.x,
      r.y + 1,
      `synced lyrics${source} · offset ${l.offsetMs >= 0 ? "+" : "−"}${Math.abs(l.offsetMs)} ms`,
      "text_dim",
      {
        max: r.w,
      },
    );
    const cur = currentLine(l, store.position());
    for (let y = r.y + 3; y < r.y + r.h; y++) {
      const row = syncedRow(l, cur, y, mid);
      if (!row) continue;
      centered(c, r, y, row.text, row.fg, row.bold);
      const at = cur + (y - mid);
      c.hit({ rect: { x: r.x, y, w: r.w, h: 1 }, click: () => seekToLine(store, at) });
    }
    return;
  }
  if (l.instrumental) {
    centered(c, r, mid, "♪ instrumental ♪", "text_dim");
    return;
  }
  if (l.plain) {
    c.text(r.x, r.y + 1, `lyrics${source}`, "text_dim", { max: r.w });
    const lines = l.plain.split("\n");
    const st = scroll(store);
    if (st.trackId !== t.id) Object.assign(st, { trackId: t.id, top: 0 });
    st.top = Math.max(0, Math.min(st.top, lines.length - (r.h - 3)));
    lines
      .slice(st.top, st.top + r.h - 3)
      .forEach((line, i) => centered(c, r, r.y + 3 + i, line, "text"));
    return;
  }
  centered(c, r, mid, "No lyrics found", "text_dim");
}

export const lyricsView: ViewDef = {
  id: "lyrics",
  kind: "custom",
  filterable: false,
  title: () => "Lyrics",
  crumb: () => ["Lyrics"],
  draw,
  foot({ store }) {
    const l = store.d.lyrics;
    if (!l || l.trackId !== store.d.player?.track?.id || !l.source) return "";
    return l.lines?.length
      ? `synced via ${SOURCE[l.source]} · [ ] seek`
      : `via ${SOURCE[l.source]}`;
  },
  onAction(action, count, { store }) {
    const d =
      action === "down"
        ? count
        : action === "up"
          ? -count
          : action === "pageDown"
            ? 10 * count
            : action === "pageUp"
              ? -10 * count
              : 0;
    if (!d) return false;
    // Plain lyrics scroll (the draw clamps); synced lyrics follow the playback position.
    scroll(store).top = Math.max(0, scroll(store).top + d);
    return true;
  },
};
