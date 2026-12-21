import type { Key, KeyEventLike } from "./types.ts";

/** OpenTUI key names (agent://OpenTuiApi §7) → normalized names. */
const EVENT_NAMES: Record<string, Key> = {
  return: "Enter",
  enter: "Enter",
  linefeed: "Enter",
  escape: "Esc",
  esc: "Esc",
  tab: "Tab",
  backspace: "BS",
  delete: "Del",
  insert: "Ins",
  pageup: "PgUp",
  pagedown: "PgDn",
  home: "Home",
  end: "End",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  space: "Space",
};
for (let i = 1; i <= 12; i++) EVENT_NAMES[`f${i}`] = `F${i}`;

/** Names accepted in keymap files (case-insensitive) → normalized names. */
const FILE_NAMES: Record<string, Key> = {
  ...EVENT_NAMES,
  cr: "Enter",
  bs: "BS",
  del: "Del",
  ins: "Ins",
  pgup: "PgUp",
  pgdn: "PgDn",
  pgdown: "PgDn",
};

/** Canonical named keys, for display and validation. */
const NAMED = new Set(Object.values(EVENT_NAMES));

/** Placeholder for the leader key in sequences (vim tables and user files). */
export const LEADER = "<leader>";

function mods(ctrl: boolean, alt: boolean, shift: boolean): string {
  return (ctrl ? "C-" : "") + (alt ? "A-" : "") + (shift ? "S-" : "");
}

/** A single printable code point (no controls, no DEL), or null. */
function printableChar(s: string): string | null {
  const cp = s.codePointAt(0);
  if (cp === undefined || String.fromCodePoint(cp).length !== s.length) return null;
  return cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp < 0xa0) ? s : null;
}

const isLetter = (c: string) => c.toLowerCase() !== c.toUpperCase();

/**
 * Normalize an OpenTUI KeyEvent to a Key (DemoSpec §6 "Key naming"). Returns null for key releases, Super/Hyper
 * chords, Ctrl+Shift letter chords (ignored, as in the demo) and anything that is not a single key.
 */
export function keyFromEvent(e: KeyEventLike): Key | null {
  if (e.eventType === "release" || e.super || e.hyper) return null;
  const named = EVENT_NAMES[e.name];
  // Space never carries S- (Shift-Space is just Space).
  if (named) return mods(e.ctrl, e.meta, e.shift && named !== "Space") + named;

  let ch: string | null;
  if (e.ctrl) {
    ch = printableChar(e.name);
    if (ch && isLetter(ch)) {
      if (e.shift || ch !== ch.toLowerCase()) return null;
    }
  } else if (e.meta) {
    // Legacy Alt arrives as ESC + char; the char after ESC already has Shift applied.
    ch =
      (e.sequence.startsWith("\x1b") ? printableChar(e.sequence.slice(1)) : null) ??
      printableChar(e.name);
    if (ch && e.shift && isLetter(ch)) ch = ch.toUpperCase();
  } else {
    // The sequence carries Shift for symbols ("?" rather than "/"); fall back to the name for kitty-style events.
    ch = printableChar(e.sequence) ?? printableChar(e.name);
    if (ch && e.shift && isLetter(ch)) ch = ch.toUpperCase();
  }
  if (!ch) return null;
  if (ch === " ") return `${mods(e.ctrl, e.meta, false)}Space`;
  return mods(e.ctrl, e.meta, false) + ch;
}

/**
 * The keys an event stands for. Two Esc presses in quick succession reach a legacy terminal as ESC ESC, which parses
 * as Alt-Esc; nothing binds Alt-Esc, so it counts as two Esc presses (backing out of two layers at once, as in vim).
 */
export function keysFromEvent(e: KeyEventLike): Key[] {
  const k = keyFromEvent(e);
  if (k === "A-Esc") return ["Esc", "Esc"];
  return k ? [k] : [];
}

/**
 * Parse one key as written in a keymap file: `j`, `G`, `C-n`, `Ctrl-n`, `A-Down`, `Alt-Up`, `S-Tab`, `Shift-F3`,
 * `pgup`, `" "` (Space). Returns the normalized Key or null when invalid.
 */
export function parseKey(s: string): Key | null {
  if (s === " ") return "Space";
  let ctrl = false;
  let alt = false;
  let shift = false;
  let rest = s;
  for (;;) {
    const m = /^(c|ctrl|control|a|alt|m|meta|s|shift)-(.+)$/i.exec(rest);
    if (!m) break;
    const mod = (m[1] as string).toLowerCase();
    if (mod === "c" || mod === "ctrl" || mod === "control") ctrl = true;
    else if (mod === "s" || mod === "shift") shift = true;
    else alt = true;
    rest = m[2] as string;
  }
  let ch = printableChar(rest);
  if (ch === " ") ch = null;
  if (ch) {
    if (isLetter(ch)) {
      if (shift) ch = ch.toUpperCase();
      // Ctrl chords are case-insensitive in terminals; "C-P" means Ctrl+p.
      if (ctrl) {
        if (shift) return null;
        ch = ch.toLowerCase();
      }
    } else if (shift) return null;
    return mods(ctrl, alt, false) + ch;
  }
  const named = FILE_NAMES[rest.toLowerCase()];
  if (!named) return null;
  return mods(ctrl, alt, shift && named !== "Space") + named;
}

/**
 * Parse a key sequence: keys separated by spaces (`"g g"`, `"<leader> l"`, `"C-x C-s"`). A single `" "` is Space.
 * Returns null when any key is invalid.
 */
export function parseSeq(s: string): Key[] | null {
  if (s === " ") return ["Space"];
  const tokens = s.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0] === "") return null;
  const out: Key[] = [];
  for (const t of tokens) {
    if (t.toLowerCase() === LEADER) {
      out.push(LEADER);
      continue;
    }
    const k = parseKey(t);
    if (!k) return null;
    out.push(k);
  }
  return out;
}

/** Whether `k` is a normalized Key (what keyFromEvent can produce). */
export function isKey(k: Key): boolean {
  return parseKey(k) === k;
}

/** Human form for help and the palette: `C-p` → `Ctrl-P`, `S-Tab` → `Shift-Tab`, `A-Up` → `Alt-Up`. */
export function displayKey(k: Key): string {
  const m = /^((?:[CAS]-)*)(.+)$/.exec(k);
  if (!m || !m[1]) return k;
  const base = m[2] as string;
  const parts = (m[1].match(/[CAS]/g) ?? []).map((c) =>
    c === "C" ? "Ctrl" : c === "A" ? "Alt" : "Shift",
  );
  const shown = m[1].includes("C") && !NAMED.has(base) ? base.toUpperCase() : base;
  return `${parts.join("-")}-${shown}`;
}

/** Display a sequence: keys joined by spaces (`g g`, `\ l`, `Space p`). */
export function displaySeq(keys: readonly Key[]): string {
  return keys.map(displayKey).join(" ");
}
