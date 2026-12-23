import type { Key } from "../keymap/index.ts";
import { fuzzy } from "../text.ts";
import type { Command } from "../views/types.ts";
import { endSelection, moveBy } from "./actions.ts";
import { helpRows } from "./help.ts";
import type { Store } from "./index.ts";
import { paletteItems } from "./palette.ts";

/**
 * Key routing (DemoSpec §7.1): palette → dialog → help → INSERT input → keymap engine. The engine owns NORMAL,
 * VISUAL and SELECT; INSERT (the `/` filter, a view's input) and COMMAND (the palette) are handled here.
 */
export function handleKey(s: Store, k: Key): void {
  const o = s.ui.overlay;
  if (o?.kind === "palette") return paletteKey(s, k);
  if (o?.kind === "dialog") {
    if (!o.dialog.key(k, s) && (k === "Esc" || k === "q")) s.closeOverlay();
    return;
  }
  if (o?.kind === "help") return helpKey(s, k);
  if (s.mode === "INSERT") return insertKey(s, k);
  s.ui.hint = null;
  // A toast that offers Enter (an expired login) takes it while it shows.
  if (k === "Enter" && s.mode === "NORMAL" && !s.engineState.pending.length && s.runToastAction())
    return;
  for (const d of s.engine.feed(k)) {
    s.run(d.action, d.count);
    if (d.endsSelection) endSelection(s);
  }
}

/** A printable key as text (`Space` is a space), or null for named keys and chords. */
export function printable(k: Key): string | null {
  if (k === "Space") return " ";
  return [...k].length === 1 ? k : null;
}

function insertKey(s: Store, k: Key): void {
  if (s.ui.insert === "drawer") return s.zen.drawerKey(k, printable(k));
  if (s.ui.insert === "view") {
    const def = s.view();
    if (def.insert?.key(k, s.ctx())) return;
    if (k === "Esc" || k === "Enter") s.normal();
    else if (k === "Up" || k === "Down") moveBy(s, k === "Up" ? -1 : 1, false);
    return;
  }
  // The `/` filter (DemoSpec §7.7).
  const c = s.cursor();
  const set = (f: string) => {
    s.ui.filter = f;
    c.cur = 0;
    c.top = 0;
    c.anchor = null;
    // Only the filter changed: the rows are filtered again from the cache, not rebuilt.
    s.touch();
  };
  if (k === "Esc") {
    set("");
    s.normal();
  } else if (k === "Enter") s.normal();
  else if (k === "BS") set([...s.ui.filter].slice(0, -1).join(""));
  else if (k === "C-u") set("");
  else if (k === "Up" || k === "Down") moveBy(s, k === "Up" ? -1 : 1, false);
  else {
    const ch = printable(k);
    if (ch) set(s.ui.filter + ch);
  }
}

function paletteKey(s: Store, k: Key): void {
  const o = s.ui.overlay;
  if (o?.kind !== "palette") return;
  const items = paletteItems(s, o.query);
  switch (k) {
    case "Esc":
      s.closeOverlay();
      return;
    case "Enter": {
      const q = o.query.trim();
      s.closeOverlay();
      if (q === "q" || q === "q!" || q === "quit") {
        s.run("quit");
        return;
      }
      runCommand(s, items[o.sel]?.cmd);
      return;
    }
    case "Down":
    case "C-n":
    case "Tab":
      o.sel = items.length ? (o.sel + 1) % items.length : 0;
      return;
    case "Up":
    case "C-p":
    case "S-Tab":
      o.sel = items.length ? (o.sel - 1 + items.length) % items.length : 0;
      return;
    case "BS":
      o.query = [...o.query].slice(0, -1).join("");
      o.sel = 0;
      return;
    case "C-u":
      o.query = "";
      o.sel = 0;
      return;
  }
  const ch = printable(k);
  if (ch) {
    o.query += ch;
    o.sel = 0;
  }
}

/** Run a palette command (after the palette closed). */
export function runCommand(s: Store, cmd: Command | undefined): void {
  if (!cmd) return;
  if (cmd.run) cmd.run(s);
  else if (cmd.action) s.run(cmd.action);
}

/** Scroll the help by `n` rows; the last ones stay on screen. */
export function scrollHelp(s: Store, n: number): void {
  const o = s.ui.overlay;
  if (o?.kind !== "help") return;
  const last = Math.max(0, helpRows(s, o.query).length - 10);
  o.scroll = Math.max(0, Math.min(o.scroll + n, last));
}

/** Help (DemoSpec §4.3) plus search (PLAN §17.3): `/` types a query that filters the rows. */
function helpKey(s: Store, k: Key): void {
  const o = s.ui.overlay;
  if (o?.kind !== "help") return;
  if (o.typing) {
    if (k === "Esc") {
      o.query = "";
      o.typing = false;
    } else if (k === "Enter") o.typing = false;
    else if (k === "BS") o.query = [...o.query].slice(0, -1).join("");
    else if (k === "C-u") o.query = "";
    else if (k === "Down") scrollHelp(s, 1);
    else if (k === "Up") scrollHelp(s, -1);
    else {
      const ch = printable(k);
      if (ch) o.query += ch;
    }
    if (k !== "Down" && k !== "Up") o.scroll = 0;
    return;
  }
  switch (k) {
    case "Esc":
      if (o.query) {
        o.query = "";
        o.scroll = 0;
      } else s.closeOverlay();
      return;
    case "q":
    case "?":
      s.closeOverlay();
      return;
    case "/":
      o.typing = true;
      return;
    case "j":
    case "Down":
      scrollHelp(s, 1);
      return;
    case "k":
    case "Up":
      scrollHelp(s, -1);
      return;
    case "PgDn":
    case "C-d":
    case "Space":
      scrollHelp(s, 10);
      return;
    case "PgUp":
    case "C-u":
      scrollHelp(s, -10);
      return;
  }
}

/** Fuzzy rank helper shared by the palette and help: score > 0, best first, stable. */
export function rank<T>(items: T[], query: string, text: (t: T) => string): T[] {
  if (!query) return items;
  return items
    .map((it, i) => ({ it, i, score: fuzzy(query, text(it)) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.it);
}
