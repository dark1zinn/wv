import { LEADER } from "./keys.ts";
import type { ActionId, Binding, Key, KeymapName, KeymapOverrides, KeymapTable } from "./types.ts";

/** Binding from a space-separated sequence of normalized keys. */
function bind(seq: string, action: ActionId, desc?: string): Binding {
  return desc ? { keys: seq.split(" "), action, desc } : { keys: seq.split(" "), action };
}

/** Shared by every keymap (DemoSpec §6, PLAN §17.4). */
export const COMMON: readonly Binding[] = [
  bind("?", "help"),
  bind(":", "palette"),
  bind("C-p", "palette"),
  bind("/", "filter"),
  bind("Esc", "cancel"),
  bind("Tab", "focusNext"),
  bind("S-Tab", "focusPrev"),
  bind(">", "next"),
  bind("<", "prev"),
  bind("]", "seekFwd"),
  bind("[", "seekBack"),
  bind("+", "volUp"),
  bind("=", "volUp"),
  bind("-", "volDown"),
  bind("m", "mute"),
  bind("C-l", "redraw"),
  bind("q", "quit"),
  bind("Q", "quitAll"),
  bind("L", "like"),
  bind("s", "shuffle"),
  bind("r", "repeat"),
  bind("a", "addEnd"),
  bind("A", "addNext"),
  bind("Enter", "open"),
  bind("Up", "up"),
  bind("Down", "down"),
  bind("PgUp", "pageUp"),
  bind("PgDn", "pageDown"),
  bind("Home", "top"),
  bind("End", "bottom"),
  bind("Left", "focusLeft"),
  bind("Right", "focusRight"),
  bind("Z", "ui.zen"),
];

/** Selection-mode keys (VISUAL and SELECT): act on the selection and return to NORMAL (DemoSpec §7.1 step 8). */
export const SELECTION: readonly Binding[] = [
  bind("d", "remove"),
  bind("x", "remove"),
  bind("y", "yank"),
  bind("a", "addEnd"),
  bind("A", "addNext"),
  bind("D", "download"),
  bind("L", "like"),
];

const GOTO: readonly Binding[] = [
  bind("g s", "view:search"),
  bind("g l", "view:liked"),
  bind("g p", "view:playlists"),
  bind("g q", "view:queue"),
  bind("g d", "view:downloads"),
  bind("g a", "view:accounts"),
  bind("g c", "view:settings"),
  bind("g r", "view:sync"),
  // Library views the PLAN table leaves out: albums, artists, local files.
  bind("g b", "view:albums"),
  bind("g t", "view:artists"),
  bind("g f", "view:local"),
];

/** Default keymap extras. `d y x u` stay unbound on purpose (they show the "isn't bound" hint). */
export const DEFAULT_EXTRAS: readonly Binding[] = [
  bind("Space", "toggle"),
  bind("Del", "remove"),
  bind("C-c", "yank"),
  bind("C-v", "pasteAfter"),
  bind("S-Up", "extendUp"),
  bind("S-Down", "extendDown"),
  bind("C-z", "undo"),
  bind("C-y", "redo"),
  bind("1", "view:search"),
  bind("2", "view:liked"),
  bind("3", "view:playlists"),
  bind("4", "view:queue"),
  bind("5", "view:downloads"),
  bind("6", "view:accounts"),
  bind("7", "view:settings"),
  bind("8", "view:sync"),
  bind("9", "view:albums"),
  bind("0", "view:artists"),
  bind("F2", "view:local"),
  bind("F3", "searchNext"),
  bind("S-F3", "searchPrev"),
  bind("i", "toggleInfo"),
  bind("l", "lyrics"),
  bind("f", "fixMatch"),
  bind("D", "download"),
  bind("A-Up", "moveUp"),
  bind("A-Down", "moveDown"),
  bind("P", "discordPrivate"),
];

/** vim extras; `<leader>` is replaced by the configured leader (default `\`). */
export const VIM_EXTRAS: readonly Binding[] = [
  bind("j", "down"),
  bind("k", "up"),
  bind("C-d", "halfDown"),
  bind("C-u", "halfUp"),
  bind("C-f", "pageDown"),
  bind("C-b", "pageUp"),
  bind("g g", "top"),
  bind("G", "bottom"),
  bind("h", "focusLeft"),
  bind("l", "focusRight"),
  bind("Space", "toggle"),
  bind("d d", "remove"),
  bind("x", "remove"),
  bind("y y", "yank"),
  bind("p", "pasteAfter", "Put after"),
  bind("P", "pasteBefore", "Put before"),
  bind("V", "visual"),
  bind("u", "undo"),
  bind("C-r", "redo"),
  bind("n", "searchNext"),
  bind("N", "searchPrev"),
  bind("i", "toggleInfo"),
  bind("J", "moveDown"),
  bind("K", "moveUp"),
  bind(`${LEADER} l`, "lyrics"),
  bind(`${LEADER} f`, "fixMatch"),
  bind(`${LEADER} d`, "download"),
  bind(`${LEADER} D`, "discordPrivate"),
  ...GOTO,
];

/** helix extras: `Space` is a menu, digits are unbound. */
export const HELIX_EXTRAS: readonly Binding[] = [
  bind("j", "down"),
  bind("k", "up"),
  bind("C-d", "halfDown"),
  bind("C-u", "halfUp"),
  bind("g g", "top"),
  bind("g e", "bottom"),
  bind("h", "focusLeft"),
  bind("l", "focusRight"),
  bind("Space p", "toggle"),
  bind("Space i", "toggleInfo"),
  bind("Space l", "lyrics"),
  bind("Space f", "fixMatch"),
  bind("Space d", "download"),
  bind("Space D", "discordPrivate"),
  bind("Space s", "view:search"),
  bind("x", "extendLine"),
  bind("%", "selectAll"),
  bind(";", "collapse"),
  bind("v", "selectMode"),
  bind("d", "remove", "Delete selection"),
  bind("y", "yank"),
  bind("p", "pasteAfter", "Paste after"),
  bind("P", "pasteBefore", "Paste before"),
  bind("u", "undo"),
  bind("U", "redo"),
  bind("n", "searchNext"),
  bind("N", "searchPrev"),
  bind("J", "moveDown"),
  bind("K", "moveUp"),
  ...GOTO,
];

const EXTRAS: Record<KeymapName, readonly Binding[]> = {
  default: DEFAULT_EXTRAS,
  vim: VIM_EXTRAS,
  helix: HELIX_EXTRAS,
};

/** vim's own default leader. */
export const DEFAULT_LEADER: Key = "\\";

/** Where a single-key binding on a custom leader moves (PLAN §17.4: leader Space puts play/pause on `\ \`). */
const DISPLACED: Key[] = [DEFAULT_LEADER, DEFAULT_LEADER];

/** Keymaps with digit counts (`5j`, `3>`). */
export const HAS_COUNTS: Record<KeymapName, boolean> = { default: false, vim: true, helix: false };

export interface ResolvedTable extends KeymapTable {
  name: KeymapName;
  /** vim only. */
  leader?: Key;
}

/** Exact sequence equality. */
export const sameKeys = (a: readonly Key[], b: readonly Key[]) =>
  a.length === b.length && a.every((k, i) => k === b[i]);

/** `<leader>` replaced; null when the keymap has no leader (validation reports those). */
function expandSeq(keys: Key[], leader: Key | undefined): Key[] | null {
  if (!keys.includes(LEADER)) return keys;
  return leader ? keys.map((k) => (k === LEADER ? leader : k)) : null;
}

/** Built-in bindings with the leader expanded; a single-key binding on the leader key itself moves to `\ \`. */
function expandBuiltin(bs: readonly Binding[], leader: Key | undefined): Binding[] {
  const out: Binding[] = [];
  for (const b of bs) {
    const keys = expandSeq(b.keys, leader);
    if (!keys) continue;
    const displaced = leader !== undefined && leader !== DEFAULT_LEADER && sameKeys(keys, [leader]);
    out.push(keys === b.keys && !displaced ? b : { ...b, keys: displaced ? DISPLACED : keys });
  }
  return out;
}

/** Whether `keys` begins with `prefix` (equal sequences included). */
export function startsWith(keys: readonly Key[], prefix: readonly Key[]): boolean {
  return prefix.length <= keys.length && prefix.every((k, i) => k === keys[i]);
}

/**
 * Built-in table for `name` with user overrides layered on top (PLAN §17.4 "layered TOML tables").
 * Leader precedence (vim only): `leader` argument, then the override file, then `\`.
 */
export function resolveTable(
  name: KeymapName,
  overrides?: KeymapOverrides,
  leaderArg?: Key,
): ResolvedTable {
  const leader = name === "vim" ? (leaderArg ?? overrides?.leader ?? DEFAULT_LEADER) : undefined;
  const table: ResolvedTable = {
    name,
    normal: expandBuiltin([...COMMON, ...EXTRAS[name]], leader),
    visual: [...SELECTION],
  };
  if (leader) table.leader = leader;
  for (const layer of ["normal", "visual"] as const) {
    const o = overrides?.layers[layer];
    if (!o) continue;
    const unbind = o.unbind.flatMap((seq) => {
      const keys = expandSeq(seq, leader);
      return keys ? [keys] : [];
    });
    let bs = table[layer].filter((b) => !unbind.some((u) => startsWith(b.keys, u)));
    for (const ub of o.bind) {
      const keys = expandSeq(ub.keys, leader);
      if (!keys) continue;
      bs = bs.filter((b) => !sameKeys(b.keys, keys));
      bs.push(keys === ub.keys ? ub : { ...ub, keys });
    }
    table[layer] = bs;
  }
  return table;
}
