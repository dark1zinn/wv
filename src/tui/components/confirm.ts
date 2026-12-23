import type { Store } from "../store/index.ts";
import type { Dialog, Seg } from "../views/types.ts";
import { drawSegs } from "./main.ts";

/**
 * A yes/no dialog for actions that change something outside wv (logging out, writing a sync plan to the accounts):
 * `Enter`/`y` runs `onYes` and closes, `Esc`/`n`/`q` closes. The last line says so (`↵ log out · Esc cancel`); a click
 * on either half does the same.
 */
export function confirmDialog(o: {
  title: string;
  lines: Seg[][];
  /** What yes does, for the last line: `log out`. */
  yes: string;
  onYes(s: Store): void;
}): Dialog {
  const yes = `↵ ${o.yes}`;
  const no = "Esc cancel";
  const accept = (s: Store) => {
    s.closeOverlay();
    o.onYes(s);
  };
  const width = (segs: Seg[]) =>
    segs.reduce((n, sg) => (sg.at ?? n) + (sg.w ?? Bun.stringWidth(sg.text)), 0);
  const widest = Math.max(
    Bun.stringWidth(o.title) + 4,
    Bun.stringWidth(`${yes} · ${no}`),
    ...o.lines.map(width),
  );
  return {
    title: o.title,
    size: (W, H) => ({
      w: Math.min(Math.max(40, widest + 4), W - 4),
      h: Math.min(o.lines.length + 4, H - 6),
      y: 3,
    }),
    draw(c, r, s) {
      const inner = r.w - 4;
      const room = r.h - 4;
      o.lines
        .slice(0, room)
        .forEach((segs, i) => drawSegs(c, r.x + 2, r.y + 1 + i, inner, segs, null));
      const y = r.y + r.h - 2;
      const st = { max: inner, bg: "surface" as const };
      c.text(r.x + 2, y, `${yes} · ${no}`, "text_dim", st);
      const yw = Bun.stringWidth(yes);
      c.hit({ rect: { x: r.x + 2, y, w: yw, h: 1 }, click: () => accept(s) });
      const nx = r.x + 2 + yw + 3;
      c.hit({
        rect: { x: nx, y, w: Bun.stringWidth(no), h: 1 },
        click: () => s.closeOverlay(),
      });
    },
    key(k, s) {
      if (k === "Enter" || k === "y") {
        accept(s);
        return true;
      }
      // Esc, n and q close (unhandled Esc/q close any dialog); every other key is swallowed.
      if (k === "n") {
        s.closeOverlay();
        return true;
      }
      return k !== "Esc" && k !== "q";
    },
  };
}
