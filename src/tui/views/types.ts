import type { TrackInfo } from "../../ipc/protocol.ts";
import type { Params } from "../../ipc/schema.ts";
import type { Canvas, Color, Rect } from "../components/canvas.ts";
import type { ActionId, Key, ViewId as KeymapViewId } from "../keymap/types.ts";
import type { Store } from "../store/index.ts";

/**
 * The view contract (src/tui/README.md): a view is a plain object registered in views/registry.ts. The shell owns the
 * frame, cursor, selection, filter, keys and mouse; a view supplies titles, rows and its own actions.
 */

/** Views reachable from keys (`view:*` actions) plus the detail views opened from lists. */
export type ViewId = KeymapViewId | "album" | "artist" | "playlist";

/**
 * Where the main pane is. `arg` is "" for top-level views; detail views use it for their subject: `album:<id>`,
 * `artist:<id>`, `playlist:<id>` (an account playlist) or `playlist:g<id>` (a linked group), `search:<query>`.
 */
export interface ViewRef {
  id: ViewId;
  arg: string;
}

export const viewKey = (r: ViewRef): string => `${r.id}:${r.arg}`;

export function parseViewKey(key: string): ViewRef | null {
  const at = key.indexOf(":");
  if (at < 0) return null;
  return { id: key.slice(0, at) as ViewId, arg: key.slice(at + 1) };
}

/** A styled run of text in a row or detail line. `w` pads (or truncates) it to that many cells. */
export interface Seg {
  text: string;
  /** Default `text`. Ignored on the focused cursor row, which uses `sel_text`. */
  fg?: Color;
  w?: number;
  /** Start column relative to the content's left edge; default: right after the previous segment. */
  at?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** A button inside the row: a click selects the row, then runs this. */
  click?: () => void;
}

/**
 * List rows. `header` rows are never selectable (the cursor skips them) and survive the filter. `track` rows get the
 * standard columns (DemoSpec §3.2); `item` rows draw their segments. `loading` is a placeholder for a row whose page
 * has not arrived yet (paged lists).
 */
export type Row =
  | {
      type: "header";
      text: string;
      /** `section`: bold dim (default); `note`: dim italic (e.g. `nothing playing`). */
      style?: "section" | "note";
    }
  | {
      type: "track";
      /** Unique within the view (selection and cursor identity), e.g. `q3` or the track id. */
      id: string;
      track: TrackInfo;
      /** The `#` column: a position (`12`), `+` for autoplay rows, or "". */
      num: string;
      /** Text the `/` filter matches against. */
      match: string;
      /** Draw as the playing row; default: the row's track is the player's track. */
      playing?: boolean;
      /** View data (e.g. the queue index). */
      data?: unknown;
    }
  | { type: "item"; id: string; segs: Seg[]; match: string; data?: unknown }
  | { type: "loading"; id: string; index: number };

export type SelectableRow = Exclude<Row, { type: "header" }>;
export type TrackRow = Extract<Row, { type: "track" }>;

/** What Enter plays a track row in (player.play): an IPC target, or explicit ids. */
export type PlayContext =
  { target: NonNullable<NonNullable<Params<"player.play">>["target"]> } | { trackIds: number[] };

export interface ViewCtx {
  store: Store;
  ref: ViewRef;
}

/** Extra rows above the list (the search input box). */
export interface ViewHead {
  height(ctx: ViewCtx): number;
  draw(c: Canvas, r: Rect, ctx: ViewCtx): void;
}

export interface ViewDef {
  id: ViewId;
  /** Main pane title, e.g. `Liked songs`. */
  title(ctx: ViewCtx): string;
  /** Title bar breadcrumb parts, e.g. `["Library", "Liked songs"]`. */
  crumb(ctx: ViewCtx): string[];
  /** Dim text after the title (playlist detail: `[S+Y] mirror · ✓ synced`). */
  sub?(ctx: ViewCtx): string;
  /** `tracks` draws the column header and track rows; `list` draws item rows; `custom` paints via `draw`. */
  kind: "tracks" | "list" | "custom";
  /**
   * The rows. Called again only when the store's data version changes (see Store.invalidate), so it may build
   * arrays freely; never fetch from here (use `enter`/`visible`).
   */
  rows?(ctx: ViewCtx): Row[];
  /**
   * Rows come and go above the cursor by themselves: keep the cursor on its row (by id), so that a key never acts on
   * another one than the user saw.
   */
  follow?: boolean;
  /** Foot text on the bottom border. */
  foot?(ctx: ViewCtx): string;
  /** Detail footer lines for the cursor row (Downloads, Sync, Accounts, Settings). */
  detail?(row: SelectableRow, ctx: ViewCtx): Seg[][];
  /** Shown when there are no rows (default `Nothing here yet`). */
  empty?(ctx: ViewCtx): string;
  head?: ViewHead;
  /** custom kind: paint the content area (inside the border, below the title). */
  draw?(c: Canvas, r: Rect, ctx: ViewCtx): void;
  /** Called each time the view becomes current (load or refresh data here). */
  enter?(ctx: ViewCtx): void;
  /** Called on paint with the visible row range [from, to) (paged lists fetch windows here). */
  visible?(ctx: ViewCtx, from: number, to: number): void;
  /**
   * Handle an action before the shell does (count ≥ 1). Return true when handled. Gets every action while the view is
   * current and the main pane is focused, plus `lyrics`/`fixMatch`/`download`… from any pane.
   */
  onAction?(action: ActionId, count: number, ctx: ViewCtx): boolean;
  /** Enter on a row; return true when handled. Default: track rows play in `context()`. */
  open?(row: SelectableRow, ctx: ViewCtx): boolean;
  /** Playback context for Enter on a track row; default: the ids of the view's track rows. */
  context?(ctx: ViewCtx): PlayContext | null;
  /** The view enters INSERT on open and handles INSERT keys itself (Search). */
  insert?: {
    /** Enter INSERT when the view opens (`goView`). */
    onOpen: boolean;
    /** Mode-line hint while in INSERT. */
    hint: string;
    /** Return false to let the shell handle the key (Esc leaves INSERT, ↑/↓ move). */
    key(key: Key, ctx: ViewCtx): boolean;
  };
  /** Mode-line hint in NORMAL (Settings: `↵ / ← → change value · Tab panes · ? help`). */
  hint?(ctx: ViewCtx): string | null;
  /** `/` filters this view (default true; Lyrics: false). */
  filterable?: boolean;
}

/** Palette entry. `action` shows its binding; `run` defaults to running `action`. */
export interface Command {
  label: string;
  action?: ActionId;
  run?(store: Store): void;
}

/** A modal dialog (fix match, messages, confirmations): drawn as an overlay box, owns the keys while open. */
export interface Dialog {
  title: string;
  size(W: number, H: number): { w: number; h: number; y?: number };
  /** `r` is the box; draw inside it (the shell draws the frame and title). */
  draw(c: Canvas, r: Rect, store: Store): void;
  /** Return false for unhandled keys; Esc closes the dialog when unhandled. */
  key(key: Key, store: Store): boolean;
}
