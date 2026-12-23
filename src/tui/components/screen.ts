import {
  type MouseEvent,
  type OptimizedBuffer,
  Renderable,
  type RenderableOptions,
  type RenderContext,
} from "@opentui/core";
import { MIN_COLS, MIN_ROWS } from "../layout.ts";
import type { Store } from "../store/index.ts";
import { wrapWords } from "../text.ts";
import { Canvas, type Hit, hitAt } from "./canvas.ts";
import { drawNowPlaying, drawSidebar, drawStatus, drawTitleBar } from "./frame.ts";
import { drawMain } from "./main.ts";
import { drawDialog, drawHelp, drawPalette, drawToasts, drawWhichKey } from "./overlays.ts";
import { drawRight } from "./right.ts";
import { paintZen } from "./zen.ts";

/**
 * The whole screen as one painter: Solid mounts it full-size and the store drives repaints. Each frame draws the
 * regions in DemoSpec order (panes → now-playing → mode line → which-key → toasts → help → dialog → palette) and
 * rebuilds the hit map, so mouse targets always match what is on screen.
 */

/** Paint everything for `s` on `c` (tests call this with a plain buffer). */
export function paint(c: Canvas, s: Store): void {
  c.fill(0, 0, c.W, c.H, "bg");
  const g = s.geo();
  if (g.W < MIN_COLS || g.rows < MIN_ROWS) {
    drawTooSmall(c, g.W, g.rows);
    s.art.finish(c);
    return;
  }
  if (s.zen.on) paintZen(c, s);
  else {
    drawTitleBar(c, s);
    drawSidebar(c, s);
    drawMain(c, s);
    drawRight(c, s);
    drawNowPlaying(c, s);
    drawStatus(c, s);
  }
  c.recordCovers = true;
  drawWhichKey(c, s);
  drawToasts(c, s);
  drawHelp(c, s);
  drawDialog(c, s);
  drawPalette(c, s);
  s.art.finish(c);
}

/** What a screen below MIN_COLS×MIN_ROWS shows instead of the UI: the sizes, centred, words wrapped to fit. */
function drawTooSmall(c: Canvas, W: number, H: number): void {
  const lines = [
    ...wrapWords("Terminal too small", W),
    ...wrapWords(`${W}×${H}, needs ${MIN_COLS}×${MIN_ROWS}`, W),
    ...wrapWords("q quits", W),
  ].slice(0, H);
  const y0 = Math.max(0, Math.floor((H - lines.length) / 2));
  lines.forEach((l, i) => {
    c.text(Math.max(0, Math.floor((W - Bun.stringWidth(l)) / 2)), y0 + i, l, i ? "text" : "warn", {
      bold: i === 0,
    });
  });
}

/** Two presses on the same cell within this long make a double-click. */
const DOUBLE_CLICK_MS = 400;

export class ScreenRenderable extends Renderable {
  #store: Store | null = null;
  #unsubscribe: (() => void) | null = null;
  #hits: Hit[] = [];
  #lastDown: { x: number; y: number; at: number } | null = null;
  /** The target a press started on: drags go to it even when the pointer leaves it. */
  #pressed: Hit | null = null;
  #dragged = false;

  constructor(ctx: RenderContext, options: RenderableOptions<ScreenRenderable>) {
    super(ctx, options);
  }

  get store(): Store | null {
    return this.#store;
  }

  set store(s: Store | null) {
    this.#unsubscribe?.();
    this.#store = s;
    this.#unsubscribe = s?.subscribe(() => this.requestRender()) ?? null;
    this.requestRender();
  }

  protected override renderSelf(buffer: OptimizedBuffer): void {
    const s = this.#store;
    if (!s) return;
    s.resize(this.width, this.height);
    const c = new Canvas(buffer, s.theme, this.width, this.height);
    paint(c, s);
    this.#hits = c.hits;
  }

  protected override onMouseEvent(e: MouseEvent): void {
    const s = this.#store;
    if (!s || s.exiting) return;
    const x = e.x - this.x;
    const y = e.y - this.y;
    if (s.zen.on && !this.#zenPointer(s, e.type, x, y)) return;
    switch (e.type) {
      case "down": {
        if (e.button !== 0) return;
        const hit = hitAt(this.#hits, x, y);
        this.#pressed = hit ?? null;
        this.#dragged = false;
        // A draggable target (the progress bar) decides on release: a click there, or the end of a drag.
        if (hit?.drag) return;
        const now = s.now();
        const last = this.#lastDown;
        const dbl = last && last.x === x && last.y === y && now - last.at < DOUBLE_CLICK_MS;
        // Only a target that takes a double-click starts one: a second click where a toast or the palette just
        // closed must not open the row underneath.
        this.#lastDown = dbl || !hit?.dblclick ? null : { x, y, at: now };
        if (dbl && hit?.dblclick) hit.dblclick(x, y);
        else hit?.click?.(x, y);
        break;
      }
      case "drag":
        if (!this.#pressed?.drag) return;
        this.#dragged = true;
        this.#pressed.drag(x, y, false);
        break;
      case "drag-end":
        if (!this.#pressed?.drag || !this.#dragged) return;
        this.#pressed.drag(x, y, true);
        this.#dragged = false;
        this.#pressed = null;
        break;
      case "up": {
        const p = this.#pressed;
        this.#pressed = null;
        if (p?.drag && !this.#dragged) p.click?.(x, y);
        break;
      }
      case "scroll": {
        const dir = e.scroll?.direction;
        if (dir !== "up" && dir !== "down") return;
        hitAt(this.#hits, x, y, true)?.wheel?.(dir === "up" ? -1 : 1);
        break;
      }
      default:
        return;
    }
    s.touch();
  }

  /** Zen shows its controls while the mouse moves and lights the one under it. False: that was all. */
  #zenPointer(s: Store, type: MouseEvent["type"], x: number, y: number): boolean {
    s.zen.wake();
    const over = type === "out" ? undefined : hitAt(this.#hits, x, y);
    s.zen.point(over?.id ?? null, x);
    if (type !== "move" && type !== "over" && type !== "out") return true;
    s.touch();
    return false;
  }

  protected override destroySelf(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    super.destroySelf();
  }
}
