import { type CliRenderer, NativeImage, RGBA } from "@opentui/core";
import { decodePng, type RgbaImage } from "../../core/png.ts";
import type { ArtView, TrackInfo } from "../../ipc/protocol.ts";
import type { Canvas, Rect } from "../components/canvas.ts";
import type { Theme } from "../theme/themes.ts";
import { HALF_BLOCK, halfblockCells } from "./halfblock.ts";
import { itermAt, itermErase, itermImage } from "./iterm.ts";
import { idColor, KittyImages, MAX_CELLS, placeholderRow, type Write } from "./kitty.ts";
import type { ImageCaps } from "./types.ts";

/**
 * The album art of the playing track, drawn with the detected protocol (PLAN §18). The right pane hands over the art
 * slot each frame; the manager asks wvd for art sized to the slot's pixels (`art.get`), loads the PNG it names,
 * prepares it for the protocol (cached per image and size), and repaints when it is ready. Until then, and when a
 * track has no art, the pane's coloured initials block shows, in the art's colour once known.
 *
 * kitty and half-blocks are cells, so overlays cover them like any text. Sixel and iTerm2 images are not: while an
 * overlay touches the slot they are not drawn, and the initials block shows instead.
 */

/** Terminal cell size in pixels. */
export interface CellSize {
  width: number;
  height: number;
}

/** Where art of a given aspect sits in a slot: a cell rectangle (absolute) and the pixel size to render it at. */
export interface ArtFit extends Rect {
  /** Pixel size of the image scaled to fit the slot, aspect kept. */
  pw: number;
  ph: number;
}

/** What the manager needs from the store. */
export interface ArtHost {
  readonly images: ImageCaps;
  readonly theme: Theme;
  call(
    method: "art.get",
    params: { trackId: number; width: number; height: number },
    opts: { quiet: boolean },
  ): Promise<ArtView | null | undefined>;
  /** Repaint. */
  touch(): void;
}

/** `art.get` accepts up to this many pixels per side. */
const MAX_PX = 2048;
/** When neither the terminal nor the renderer knows the cell size. */
const DEFAULT_CELL: CellSize = { width: 8, height: 16 };
/** Prepared images kept (the playing track's, plus a few recent ones to switch back to). */
const PREPARED_MAX = 8;

/** Fit a `w`×`h` px image into `slot` (cells of `cell` px), keeping its aspect ratio, centred. */
export function fitArt(slot: Rect, cell: CellSize, w: number, h: number): ArtFit {
  const scale = Math.min((slot.w * cell.width) / w, (slot.h * cell.height) / h);
  const pw = Math.max(1, Math.round(w * scale));
  const ph = Math.max(1, Math.round(h * scale));
  const cols = Math.min(slot.w, Math.max(1, Math.round(pw / cell.width)));
  const rows = Math.min(slot.h, Math.max(1, Math.round(ph / cell.height)));
  return {
    x: slot.x + Math.floor((slot.w - cols) / 2),
    y: slot.y + Math.floor((slot.h - rows) / 2),
    w: cols,
    h: rows,
    pw,
    ph,
  };
}

const intersects = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

type Prepared =
  | { kind: "kitty"; img: RgbaImage }
  | {
      kind: "halfblock";
      img: RgbaImage;
      /** Cell colours for the theme background they were composited over. */
      cells: { bg: string; fg: RGBA[]; back: RGBA[] } | null;
    }
  | { kind: "iterm"; seq: string }
  | { kind: "sixel"; img: NativeImage };

/** Load failed (file gone, bad image): the fallback shows. */
const FAILED = "failed";

/** The renderer's output, once attached. */
interface Output {
  write: Write;
  requestRender(): void;
}

/** Sixel or iTerm2 art waiting for the end of the frame (it can only be drawn if no overlay covers it). */
interface Late {
  key: string;
  slot: Rect;
  fit: ArtFit;
  cell: CellSize;
  p: Extract<Prepared, { kind: "iterm" | "sixel" }>;
}

/** An iTerm2 image on screen: the cells it covers and their background, to erase it before the frame drops it. */
interface Shown {
  key: string;
  rect: Rect;
  bg: string;
}

interface ArtRequest {
  /** Track and pixel box. */
  key: string;
  /** undefined while pending. */
  view: ArtView | null | undefined;
}

const encoder = new TextEncoder();

export class ArtManager {
  readonly #host: ArtHost;
  readonly #kitty: KittyImages;
  #out: Output | null = null;
  #rendererCell: () => CellSize | null = () => null;
  /** The current `art.get`. */
  #req: ArtRequest | null = null;
  readonly #prepared = new Map<string, Prepared | typeof FAILED>();
  readonly #loading = new Set<string>();
  readonly #pending = new Set<Promise<unknown>>();
  #late: Late | null = null;
  #shown: Shown | null = null;
  /** iTerm2 bytes to write once the frame that blanked their cells is out. */
  #afterFrame: { seq: Uint8Array; shown: Shown } | null = null;
  #disposed = false;

  constructor(host: ArtHost) {
    this.#host = host;
    this.#kitty = new KittyImages({ tmux: host.images.tmux });
  }

  /**
   * Use `renderer` for output: kitty uploads and iTerm2 images go through its NativeSession in frame order. The
   * renderer keeps its own session private; `nativeScene.driver` is the public handle to the same session.
   */
  attach(renderer: CliRenderer): void {
    const session = renderer.nativeScene.driver;
    this.#out = {
      write: (bytes) => session.open && session.write(bytes),
      requestRender: () => renderer.requestRender(),
    };
    this.#rendererCell = () => {
      const res = renderer.resolution;
      if (!res || renderer.terminalWidth <= 0 || renderer.terminalHeight <= 0) return null;
      const width = Math.floor(res.width / renderer.terminalWidth);
      const height = Math.floor(res.height / renderer.terminalHeight);
      return width > 0 && height > 0 ? { width, height } : null;
    };
    renderer.on("frame", () => this.#writeAfterFrame());
    renderer.on("destroy", () => this.dispose());
  }

  /** Cell size: the terminal's answer to `CSI 16 t`, else the renderer's pixel resolution, else 8×16. */
  cell(): CellSize {
    return this.#host.images.cell ?? this.#rendererCell() ?? DEFAULT_CELL;
  }

  /**
   * Draw `track`'s art in `slot` (cells), or call `fallback` with the art's colour when known (no art yet, none, or
   * images off). Called while painting the right pane; `finish` completes the frame.
   */
  draw(
    c: Canvas,
    slot: Rect,
    track: TrackInfo,
    fallback: (color: `#${string}` | null) => void,
  ): void {
    const proto = this.#host.images.protocol;
    if (proto === "none" || this.#disposed) return fallback(null);
    const cell = this.cell();
    const bw = Math.min(MAX_PX, slot.w * cell.width);
    const bh = Math.min(MAX_PX, slot.h * cell.height);
    const reqKey = `${track.id}:${bw}x${bh}`;
    if (this.#req?.key !== reqKey) this.#request(reqKey, track.id, bw, bh);
    const view = this.#req!.view;
    // The answer always belongs to the request key, but check the track anyway: a stale answer must never show.
    if (!view || view.trackId !== track.id) return fallback(view?.color ?? null);
    const fit = fitArt(
      {
        ...slot,
        w: Math.min(slot.w, MAX_CELLS),
        h: Math.min(slot.h, MAX_CELLS),
      },
      cell,
      view.width,
      view.height,
    );
    const [tw, th] = proto === "halfblock" ? [fit.w, fit.h * 2] : [fit.pw, fit.ph];
    const key = `${proto}|${view.path}|${tw}x${th}|${fit.w}x${fit.h}`;
    const p = this.#get(key, view.path, tw, th, fit);
    if (!p) return fallback(view.color);
    switch (p.kind) {
      case "kitty": {
        const id = this.#kitty.use(key, fit.w, fit.h, p.img);
        if (id === null) return fallback(view.color);
        const fg = idColor(id);
        for (let r = 0; r < fit.h; r++) c.text(fit.x, fit.y + r, placeholderRow(r, fit.w), fg);
        return;
      }
      case "halfblock": {
        const bg = this.#host.theme.bg;
        if (p.cells?.bg !== bg) {
          const { rgb } = halfblockCells(p.img, bg);
          const fg: RGBA[] = [];
          const back: RGBA[] = [];
          for (let i = 0; i < rgb.length; i += 6) {
            fg.push(RGBA.fromInts(rgb[i]!, rgb[i + 1]!, rgb[i + 2]!, 255));
            back.push(RGBA.fromInts(rgb[i + 3]!, rgb[i + 4]!, rgb[i + 5]!, 255));
          }
          p.cells = { bg, fg, back };
        }
        for (let r = 0; r < fit.h; r++)
          for (let k = 0; k < fit.w; k++) {
            const i = r * fit.w + k;
            c.surface.drawText(HALF_BLOCK, fit.x + k, fit.y + r, p.cells.fg[i]!, p.cells.back[i]);
          }
        return;
      }
      default:
        // Drawn by `finish` if no overlay covers the slot; until then (and when one does) the block shows.
        fallback(view.color);
        this.#late = { key, slot, fit, cell, p };
    }
  }

  /**
   * End of the frame's painting (overlays included): draw sixel/iTerm2 art no overlay covers, and write what must
   * precede the frame (kitty uploads, erasing an iTerm2 image the frame no longer shows).
   */
  finish(c: Canvas): void {
    const late = this.#late;
    this.#late = null;
    const show = late && !c.covers.some((r) => intersects(r, late.slot)) ? late : null;
    if (show) {
      c.fill(show.slot.x, show.slot.y, show.slot.w, show.slot.h, "bg");
      const { fit, cell, p } = show;
      if (p.kind === "sixel")
        c.surface.drawImage(
          p.img,
          fit.x,
          fit.y,
          fit.w,
          fit.h,
          fit.w * cell.width,
          fit.h * cell.height,
          0,
          0,
          p.img.width,
          p.img.height,
          "sixel",
        );
    }
    const out = this.#out;
    if (!out) return;
    const bg = this.#host.theme.bg;
    const iterm = show?.p.kind === "iterm" ? { ...show, seq: show.p.seq } : null;
    const key = iterm && `${iterm.key}|${iterm.fit.x},${iterm.fit.y}|${bg}|${c.W}x${c.H}`;
    if (this.#shown && this.#shown.key !== key) {
      if (out.write(encoder.encode(itermErase(this.#shown.rect, this.#shown.bg))))
        this.#shown = null;
      else out.requestRender();
    }
    this.#afterFrame =
      iterm && key && !this.#shown
        ? {
            seq: encoder.encode(itermAt(iterm.fit.x, iterm.fit.y, iterm.seq)),
            shown: { key, rect: iterm.fit, bg },
          }
        : null;
    if (!this.#kitty.pump(out.write)) out.requestRender();
  }

  /** The terminal was suspended and resumed (Ctrl-L): images on it may be gone, so send them again. */
  reset(): void {
    this.#kitty.reset();
    this.#shown = null;
    this.#afterFrame = null;
    this.#host.touch();
  }

  /** Leaving: delete our kitty images while the terminal is still ours. Idempotent. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#out) this.#kitty.deleteAll(this.#out.write);
    this.#out = null;
    for (const p of this.#prepared.values())
      if (p !== FAILED && p.kind === "sixel") p.img.dispose();
    this.#prepared.clear();
  }

  /** Resolves once no art request or image load is in flight (tests). */
  async settled(): Promise<void> {
    while (this.#pending.size) await Promise.all(this.#pending);
  }

  #track(p: Promise<unknown>): void {
    this.#pending.add(p);
    void p.finally(() => this.#pending.delete(p));
  }

  #request(key: string, trackId: number, width: number, height: number): void {
    const req: ArtRequest = { key, view: undefined };
    this.#req = req;
    this.#track(
      this.#host.call("art.get", { trackId, width, height }, { quiet: true }).then((v) => {
        // Only the latest request may land: an answer for the previous track (or size) is dropped.
        if (this.#req !== req) return;
        req.view = v ?? null;
        this.#host.touch();
      }),
    );
  }

  /** The prepared image for `key`, starting its load when missing; null while loading or after a failed load. */
  #get(key: string, path: string, tw: number, th: number, fit: ArtFit): Prepared | null {
    const hit = this.#prepared.get(key);
    if (hit !== undefined) {
      this.#prepared.delete(key);
      this.#prepared.set(key, hit);
      return hit === FAILED ? null : hit;
    }
    if (this.#loading.has(key)) return null;
    this.#loading.add(key);
    this.#track(
      this.#load(path, tw, th, fit).then(
        (p) => this.#loaded(key, p),
        () => this.#loaded(key, FAILED),
      ),
    );
    return null;
  }

  #loaded(key: string, p: Prepared | typeof FAILED): void {
    this.#loading.delete(key);
    if (this.#disposed) {
      if (p !== FAILED && p.kind === "sixel") p.img.dispose();
      return;
    }
    this.#prepared.set(key, p);
    if (this.#prepared.size > PREPARED_MAX) {
      const [old, v] = this.#prepared.entries().next().value!;
      this.#prepared.delete(old);
      if (v !== FAILED && v.kind === "sixel") v.img.dispose();
    }
    this.#host.touch();
  }

  /** Bun.Image resizes on its own worker thread; the PNG it writes is decoded here for the protocols that need pixels. */
  async #load(path: string, tw: number, th: number, fit: ArtFit): Promise<Prepared> {
    const png = await new Bun.Image(path).resize(tw, th).png().bytes();
    const { protocol, tmux } = this.#host.images;
    switch (protocol) {
      case "kitty":
        return { kind: "kitty", img: decodePng(png) };
      case "halfblock":
        return { kind: "halfblock", img: decodePng(png), cells: null };
      case "iterm":
        return { kind: "iterm", seq: itermImage(png, fit.w, fit.h, tmux) };
      default:
        return { kind: "sixel", img: NativeImage.decode(png) };
    }
  }

  #writeAfterFrame(): void {
    const a = this.#afterFrame;
    if (!a || !this.#out) return;
    if (this.#out.write(a.seq)) {
      this.#shown = a.shown;
      this.#afterFrame = null;
    } else this.#out.requestRender();
  }
}
