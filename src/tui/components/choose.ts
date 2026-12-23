import type { Store } from "../store/index.ts";
import { wrapWords } from "../text.ts";
import type { Dialog } from "../views/types.ts";

const WIDTH = 60;

/** Pick one of a few options: `↑`/`↓` (or `j`/`k`) move, `Enter` or a click picks, `Esc` closes. */
export function chooseDialog(o: {
  title: string;
  /** Shown above the options. */
  text: string;
  options: string[];
  onPick(s: Store, index: number): void;
}): Dialog {
  let sel = 0;
  const pick = (s: Store, i: number) => {
    s.closeOverlay();
    o.onPick(s, i);
  };
  const move = (n: number) => {
    sel = Math.max(0, Math.min(sel + n, o.options.length - 1));
  };
  const text = (w: number) => wrapWords(o.text, w - 4);
  return {
    title: o.title,
    size(W, H) {
      const w = Math.min(WIDTH, W - 4);
      return { w, h: Math.min(text(w).length + o.options.length + 5, H - 2), y: 3 };
    },
    draw(c, r, s) {
      c.hit({ rect: r, wheel: (dir) => move(dir) });
      const inner = r.w - 4;
      let y = r.y + 1;
      const bottom = r.y + r.h - 2;
      const lines = text(r.w).slice(0, Math.max(0, r.h - o.options.length - 5));
      for (const l of lines) c.text(r.x + 2, y++, l, "text", { max: inner, bg: "surface" });
      y++;
      o.options.forEach((label, i) => {
        if (y >= bottom) return;
        const on = i === sel;
        const bg = on ? "sel_bg" : "surface";
        c.fill(r.x + 1, y, r.w - 2, 1, bg);
        // The marker keeps the choice visible without colour.
        c.text(r.x + 2, y, `${on ? ">" : " "} ${label}`, on ? "sel_text" : "text", {
          max: inner,
          bg,
        });
        c.hit({ rect: { x: r.x + 1, y, w: r.w - 2, h: 1 }, click: () => pick(s, i) });
        y++;
      });
      c.text(r.x + 2, bottom, "↑↓ move · ↵ choose · Esc cancel", "text_dim", {
        max: inner,
        bg: "surface",
      });
    },
    key(k, s) {
      if (k === "Down" || k === "j") move(1);
      else if (k === "Up" || k === "k") move(-1);
      else if (k === "Enter") pick(s, sel);
      else return k !== "Esc" && k !== "q";
      s.invalidate();
      return true;
    },
  };
}
