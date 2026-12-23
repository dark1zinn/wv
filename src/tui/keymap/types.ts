/**
 * Keymap contract shared by the engine and the TUI shell (PLAN §17.4, DemoSpec §6–§7).
 * Pure types: nothing here depends on OpenTUI.
 */

/** Input mode shown in the status line. INSERT and COMMAND keys are handled by the shell's input components. */
export type Mode = "NORMAL" | "VISUAL" | "SELECT" | "INSERT" | "COMMAND";

export type KeymapName = "default" | "vim" | "helix";

export const KEYMAP_NAMES: readonly KeymapName[] = ["default", "vim", "helix"];

export type ViewId =
  | "search"
  | "liked"
  | "albums"
  | "artists"
  | "local"
  | "playlists"
  | "queue"
  | "downloads"
  | "accounts"
  | "settings"
  | "sync"
  | "lyrics";

export type ActionId =
  | "help"
  | "palette"
  | "filter"
  | "cancel"
  | "focusNext"
  | "focusPrev"
  | "focusLeft"
  | "focusRight"
  | "next"
  | "prev"
  | "seekFwd"
  | "seekBack"
  | "volUp"
  | "volDown"
  | "mute"
  | "redraw"
  | "quit"
  | "quitAll"
  | "like"
  | "shuffle"
  | "repeat"
  | "addEnd"
  | "addNext"
  | "open"
  | "toggle"
  | "up"
  | "down"
  | "pageUp"
  | "pageDown"
  | "halfUp"
  | "halfDown"
  | "top"
  | "bottom"
  | "remove"
  | "yank"
  | "pasteAfter"
  | "pasteBefore"
  | "extendUp"
  | "extendDown"
  | "undo"
  | "redo"
  | "searchNext"
  | "searchPrev"
  | "toggleInfo"
  | "lyrics"
  | "fixMatch"
  | "download"
  | "moveUp"
  | "moveDown"
  | "discordPrivate"
  | "visual"
  | "extendLine"
  | "selectAll"
  | "collapse"
  | "selectMode"
  | "ui.zen"
  | `view:${ViewId}`;

/**
 * Normalized key: "j", "J", "C-p", "A-Down", "S-Up", "S-F3", "Space", "Enter", "Esc", "Tab", "S-Tab", "BS", "Del",
 * "PgUp", "PgDn", "Home", "End", "Ins", "F1"…"F12". Modifier order is always `C-A-S-`. Printable characters carry
 * Shift in the character itself ("L", ">"); `S-` is only used on named keys.
 */
export type Key = string;

/** Structural subset of OpenTUI's KeyEvent (agent://OpenTuiApi §7); Alt arrives as `meta`. */
export interface KeyEventLike {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  sequence: string;
  super?: boolean;
  hyper?: boolean;
  eventType?: "press" | "repeat" | "release";
}

/** One binding: a key sequence (`["g", "g"]`) and its action. `desc` overrides the catalogue text for help. */
export interface Binding {
  keys: Key[];
  action: ActionId;
  desc?: string;
}

/**
 * Binding layers. `normal` is used in NORMAL, VISUAL and SELECT. `visual` holds the selection-mode keys
 * (`d x y a A D L`): in VISUAL/SELECT, with nothing pending, they act on the selection immediately and the
 * engine drops back to NORMAL (DemoSpec §7.1 step 8, §7.6).
 */
export type Layer = "normal" | "visual";

export const LAYERS: readonly Layer[] = ["normal", "visual"];

export interface KeymapTable {
  normal: Binding[];
  visual: Binding[];
}

/** User changes to one layer; `unbind` runs before `bind`, and unbinding a prefix removes its whole group. */
export interface LayerOverride {
  bind: Binding[];
  unbind: Key[][];
}

/** Parsed `~/.config/wv/keymaps/<name>.toml`. */
export interface KeymapOverrides {
  /** vim only: the leader key (default `\`). */
  leader?: Key;
  layers: Partial<Record<Layer, LayerOverride>>;
}

export interface Dispatch {
  action: ActionId;
  /** Repeat count typed before the key (vim only); 1 when none was typed. */
  count: number;
  /** Set when a selection-mode key fired: the engine already switched back to NORMAL; drop the selection anchor. */
  endsSelection?: true;
}

export interface WhichKeyItem {
  key: Key;
  label: string;
}

export interface WhichKey {
  prefix: Key[];
  /** Group name for the title `"{prefix} — {name}"`: goto, leader, space menu, delete, yank or more. */
  name: string;
  items: WhichKeyItem[];
}

export interface EngineState {
  mode: Mode;
  pending: Key[];
  /** Digits typed so far (vim counts), e.g. "5". */
  count: string;
  whichKey: WhichKey | null;
  /** Unbound-key hint for the mode line; cleared by the next key. */
  hint: string | null;
}

/** A finding from keymap loading or validation (`wv config validate`). */
export interface KeymapProblem {
  severity: "error" | "warning";
  /** Location, e.g. `normal."g g"`, `leader`, `unbind[0]`. Empty for file-level problems. */
  key: string;
  message: string;
}
