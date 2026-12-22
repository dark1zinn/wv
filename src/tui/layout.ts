/**
 * Screen geometry and breakpoints (DemoSpec §1, PLAN §17.1). Pure: the frame components read these numbers and never
 * recompute breakpoints themselves. Coordinates are cells, origin top-left.
 */

/** `ui.layout`: `auto` follows the breakpoints, `compact` keeps the narrow layout, `wide` the full one. */
export type LayoutMode = "auto" | "compact" | "wide";

export interface GeometryOptions {
  /** The info (Now playing) pane is toggled on (`i`); it still needs `infoMinCols(layout)` columns. */
  showInfo: boolean;
  /** Default `auto`. */
  layout?: LayoutMode;
  /** Reserve the bottom row for a tmux status bar (the demo's simulated tmux bar). */
  tmux?: boolean;
}

export interface Pane {
  /** Left column of the pane box (border included). */
  x: number;
  /** Box width in cells; 0 when the pane is hidden. */
  w: number;
}

export interface Geometry {
  W: number;
  H: number;
  /** Rows wv draws in: H minus the tmux row. */
  rows: number;
  /** Title bar row, or null below 20 rows (PLAN §17.1 hides it). */
  titleY: number | null;
  /** Sidebar width: 24 (≥120 cols), 22 (≥90), 5 icons-only (≥70), 0 single pane; see `ui.layout` for the others. */
  SW: number;
  /** Info pane width: 36 (≥120) or 30 (≥90) when shown, else 0. */
  RW: number;
  /** Main pane width. */
  MW: number;
  side: Pane;
  main: Pane;
  right: Pane;
  /** First body row and the body height (the pane boxes, borders included). */
  bodyY: number;
  bodyH: number;
  /** Main pane content box: x, width, first row and height inside the border and padding (DemoSpec §1). */
  ix: number;
  iw: number;
  iy: number;
  ih: number;
  /** Sidebar rows available for entries (inside its border). */
  sideRows: number;
  /** First now-playing row (it takes npY and npY + 1). */
  npY: number;
  /** Mode/status line row. */
  stY: number;
  /** tmux bar row, or null. */
  tmuxY: number | null;
  /** Sidebar shows icons only (SW < 10). */
  compactSidebar: boolean;
  /** No sidebar: the main pane shows view tabs instead. */
  singlePane: boolean;
  /** All title chips fit (≥ 90 cols); narrower screens keep the last two. */
  allChips: boolean;
  /** Now-playing shows shuffle/repeat and the source text (≥ 100 cols). */
  wideNowPlaying: boolean;
}

/** Below this many rows the title bar goes away (PLAN §17.1). */
export const TITLE_MIN_ROWS = 20;
/** The info pane needs this many columns in the `auto` layout (toggling it narrower toasts a warning). */
export const INFO_MIN_COLS = 90;
/** The `wide` layout keeps side panes while the main pane stays at least this wide. */
export const MAIN_MIN_COLS = 40;
/**
 * Smallest screen wv draws: a few list rows in a single pane with the now-playing bar and mode line. Smaller
 * terminals get a message instead.
 */
export const MIN_COLS = 30;
export const MIN_ROWS = 10;

/** Columns the info pane needs in `layout` (Infinity: never, in `compact`). */
export function infoMinCols(layout: LayoutMode = "auto"): number {
  if (layout === "compact") return Number.POSITIVE_INFINITY;
  if (layout === "wide") return 24 + 30 + MAIN_MIN_COLS;
  return INFO_MIN_COLS;
}

function sideWidth(W: number, layout: LayoutMode): number {
  if (layout === "compact") return W >= 5 + MAIN_MIN_COLS ? 5 : 0;
  if (layout === "wide" && W >= 24 + MAIN_MIN_COLS) return 24;
  return W >= 120 ? 24 : W >= 90 ? 22 : W >= 70 ? 5 : 0;
}

function infoWidth(W: number, SW: number, layout: LayoutMode): number {
  if (layout === "wide") {
    const room = W - SW - MAIN_MIN_COLS;
    return room >= 36 ? 36 : room >= 30 ? 30 : 0;
  }
  if (layout === "compact" || W < INFO_MIN_COLS) return 0;
  return W >= 120 ? 36 : 30;
}

export function geometry(W: number, H: number, opts: GeometryOptions): Geometry {
  const rows = Math.max(0, H - (opts.tmux ? 1 : 0));
  const layout = opts.layout ?? "auto";
  const SW = sideWidth(W, layout);
  const RW = opts.showInfo ? infoWidth(W, SW, layout) : 0;
  const MW = Math.max(0, W - SW - RW);
  const titleY = rows >= TITLE_MIN_ROWS ? 0 : null;
  const bodyY = titleY === null ? 0 : 1;
  const npY = Math.max(bodyY, rows - 3);
  const bodyH = npY - bodyY;
  return {
    W,
    H,
    rows,
    titleY,
    SW,
    RW,
    MW,
    side: { x: 0, w: SW },
    main: { x: SW, w: MW },
    right: { x: SW + MW, w: RW },
    bodyY,
    bodyH,
    ix: SW + 2,
    iw: Math.max(0, MW - 4),
    iy: bodyY + 1,
    ih: Math.max(0, bodyH - 2),
    sideRows: SW > 0 ? Math.max(0, bodyH - 2) : 0,
    npY,
    stY: Math.max(0, rows - 1),
    tmuxY: opts.tmux ? H - 1 : null,
    compactSidebar: SW > 0 && SW < 10,
    singlePane: SW === 0,
    allChips: W >= 90,
    wideNowPlaying: W >= 100,
  };
}

/** Track-row column widths (DemoSpec §3.2); fixed columns sum to 18, the rest is split between the text columns. */
export interface TrackColumns {
  idx: 4;
  mark: 2;
  title: number;
  artist: number;
  /** 0 below 64 cells: the album column is hidden. */
  album: number;
  /** 0 below 36 cells: the source badges give way to title and artist. */
  src: 0 | 4;
  like: 2;
  time: 6;
}

export function colsFor(iw: number): TrackColumns {
  const src = iw < 36 ? 0 : 4;
  const fixed = { idx: 4, mark: 2, src, like: 2, time: 6 } as const;
  const rest = Math.max(10, iw - 14 - src);
  if (iw < 64) {
    const title = Math.floor(rest * 0.62);
    return { ...fixed, title, artist: rest - title, album: 0 };
  }
  const title = Math.floor(rest * 0.42);
  const artist = Math.floor(rest * 0.29);
  return { ...fixed, title, artist, album: rest - title - artist };
}

/**
 * Sidebar row kinds: a view entry, a section header (`LIBRARY`, `PLAYLISTS`), the separator above Queue, or a
 * playlist entry.
 */
export type SideKind = "entry" | "header" | "sep" | "playlist";

/**
 * Which sidebar rows to draw in `rows` rows, as indices into `kinds` in draw order. The demo clipped the list at the
 * bottom, hiding Settings at 80×24 (DemoSpec §12.1); here the fixed entries always stay. Rows give way in this order:
 * separators, headers (compact mode draws them as blank rows), then playlists outside a window that keeps `selected`
 * visible. Compact mode never draws separators. Only if the fixed entries alone don't fit is the list cut at the end.
 */
export function fitSidebar(
  kinds: readonly SideKind[],
  rows: number,
  opts: { compact: boolean; selected: number },
): number[] {
  let shown = kinds.map((_, i) => i).filter((i) => !(opts.compact && kinds[i] === "sep"));
  const drop = (kind: SideKind) => {
    // Drop from the bottom up so the top of the list keeps its structure longest.
    for (let k = shown.length - 1; k >= 0 && shown.length > rows; k--) {
      const i = shown[k]!;
      if (kinds[i] === kind && i !== opts.selected) shown.splice(k, 1);
    }
  };
  drop("sep");
  drop("header");
  const playlists = shown.filter((i) => kinds[i] === "playlist");
  const excess = shown.length - rows;
  if (excess > 0 && playlists.length > 0) {
    const keep = Math.max(0, playlists.length - excess);
    const at = playlists.indexOf(opts.selected);
    // A window of `keep` playlists, scrolled just enough to include the selected one.
    const start = at < 0 ? 0 : Math.min(Math.max(0, at - keep + 1), playlists.length - keep);
    const window = new Set(playlists.slice(start, start + keep));
    shown = shown.filter((i) => kinds[i] !== "playlist" || window.has(i));
  }
  return shown.slice(0, Math.max(0, rows));
}
