import type { ActionId } from "./types.ts";

export interface ActionInfo {
  /** Help / which-key text (DemoSpec §6). Bindings may override it per keymap (`Binding.desc`). */
  description: string;
  /** Command palette label (DemoSpec §4.1) when the action has a palette entry. */
  palette?: string;
  /** The action honours a count (`5j`, `3>`, `2]`); others ignore it (DemoSpec §7.2, PLAN §17.4). */
  counted?: true;
}

/** Every action the keymaps can bind, with the descriptions DemoSpec §6 lists. */
export const ACTIONS: Record<ActionId, ActionInfo> = {
  help: { description: "Help", palette: "Help" },
  palette: { description: "Command palette" },
  filter: { description: "Filter / search", palette: "Filter this list" },
  cancel: { description: "Cancel / close" },
  focusNext: { description: "Next pane" },
  focusPrev: { description: "Previous pane" },
  focusLeft: { description: "Pane left" },
  focusRight: { description: "Pane right" },
  next: { description: "Next track", palette: "Next track", counted: true },
  prev: { description: "Previous track", palette: "Previous track", counted: true },
  seekFwd: { description: "Seek +10 s", palette: "Seek forward 10 s", counted: true },
  seekBack: { description: "Seek −10 s", palette: "Seek back 10 s", counted: true },
  volUp: { description: "Volume up", palette: "Volume up", counted: true },
  volDown: { description: "Volume down", palette: "Volume down", counted: true },
  mute: { description: "Mute", palette: "Mute / unmute" },
  redraw: { description: "Redraw", palette: "Redraw screen" },
  quit: {
    description: "Quit TUI (daemon keeps playing)",
    palette: "Quit TUI (daemon keeps playing)",
  },
  quitAll: { description: "Quit and stop daemon", palette: "Quit and stop the daemon" },
  like: { description: "Like / unlike", palette: "Like / unlike" },
  shuffle: { description: "Shuffle", palette: "Toggle shuffle" },
  repeat: { description: "Cycle repeat", palette: "Cycle repeat" },
  addEnd: { description: "Add to queue", palette: "Add selection to queue" },
  addNext: { description: "Play next", palette: "Play selection next" },
  open: { description: "Play / open", palette: "Play / open selection" },
  toggle: { description: "Play / pause", palette: "Play / pause" },
  up: { description: "Up", counted: true },
  down: { description: "Down", counted: true },
  pageUp: { description: "Page up" },
  pageDown: { description: "Page down" },
  halfUp: { description: "Half page up" },
  halfDown: { description: "Half page down" },
  top: { description: "Top" },
  bottom: { description: "Bottom" },
  remove: { description: "Remove from queue", palette: "Remove selection from queue" },
  yank: { description: "Copy (yank)", palette: "Copy links of selection" },
  pasteAfter: { description: "Paste into queue", palette: "Paste into queue" },
  pasteBefore: { description: "Paste before", palette: "Paste into queue before the cursor" },
  extendUp: { description: "Extend selection up" },
  extendDown: { description: "Extend selection down" },
  undo: { description: "Undo", palette: "Undo queue change" },
  redo: { description: "Redo", palette: "Redo queue change" },
  searchNext: { description: "Next match" },
  searchPrev: { description: "Previous match" },
  toggleInfo: { description: "Info pane", palette: "Toggle info pane" },
  lyrics: { description: "Lyrics", palette: "Lyrics" },
  fixMatch: { description: "Fix match", palette: "Fix match for selection" },
  download: { description: "Download", palette: "Download selection" },
  moveUp: { description: "Move up", palette: "Move queue item up" },
  moveDown: { description: "Move down", palette: "Move queue item down" },
  discordPrivate: { description: "Discord private mode", palette: "Discord: toggle private mode" },
  visual: { description: "Visual line mode", palette: "Visual line mode" },
  extendLine: { description: "Select line / extend" },
  selectAll: { description: "Select all", palette: "Select all" },
  collapse: { description: "Collapse selection" },
  selectMode: { description: "Select mode", palette: "Select mode" },
  "ui.zen": { description: "Zen / Classic layout", palette: "Switch between Zen and Classic" },
  "view:search": { description: "Search", palette: "Go to Search" },
  "view:liked": { description: "Liked songs", palette: "Go to Liked songs" },
  "view:albums": { description: "Albums", palette: "Go to Albums" },
  "view:artists": { description: "Artists", palette: "Go to Artists" },
  "view:local": { description: "Local files", palette: "Go to Local files" },
  "view:playlists": { description: "Playlists", palette: "Go to Playlists" },
  "view:queue": { description: "Queue", palette: "Go to Queue" },
  "view:downloads": { description: "Downloads", palette: "Go to Downloads" },
  "view:accounts": { description: "Accounts", palette: "Go to Accounts" },
  "view:settings": { description: "Settings", palette: "Go to Settings" },
  "view:sync": { description: "Sync review", palette: "Go to Sync review" },
  "view:lyrics": { description: "Lyrics view", palette: "Lyrics" },
};

/** Type guard for action names read from user files. */
export function isActionId(s: string): s is ActionId {
  return Object.hasOwn(ACTIONS, s);
}
