import type { Config } from "../../core/config/schema.ts";

/**
 * Icon sets per `ui.icons` (PLAN §17.5, DemoSpec §9.2). Every glyph has a distinct shape so state is never conveyed
 * by colour alone (§9.3). `unicode` and `ascii` are verbatim from the demo; `nerd` uses Nerd Font (Font Awesome)
 * codepoints for the same roles and keeps the unicode glyph where a font icon would read worse (volume bars, cursors,
 * brackets, the dot placeholder).
 */

export type IconSet = Config["ui"]["icons"];

export type GlyphRole =
  | "play"
  | "pause"
  | "stop"
  | "heart"
  | "noheart"
  | "down"
  | "warn"
  | "shuffle"
  | "repeat"
  | "vol"
  | "voloff"
  | "on"
  | "off"
  | "half"
  | "dia"
  | "diaOff"
  | "check"
  | "search"
  | "albums"
  | "artists"
  | "local"
  | "lists"
  | "queue"
  | "dl"
  | "review"
  | "accounts"
  | "settings"
  | "bar"
  | "sel"
  | "dot"
  | "note"
  | "offline"
  | "fail"
  | "lt"
  | "gt";

export type Glyphs = Readonly<Record<GlyphRole, string>>;

const unicode: Glyphs = {
  play: "▶",
  pause: "‖",
  stop: "■",
  heart: "♥",
  noheart: "♡",
  down: "↓",
  warn: "⚠",
  shuffle: "⇄",
  repeat: "↻",
  vol: "▮",
  voloff: "▯",
  on: "●",
  off: "○",
  half: "◐",
  dia: "◆",
  diaOff: "◇",
  check: "✓",
  search: "⌕",
  albums: "▣",
  artists: "◎",
  local: "▤",
  lists: "≡",
  // The demo has ☰ (U+2630), but Unicode 16 made the trigrams wide and terminals disagree on its width.
  queue: "≡",
  dl: "⤓",
  review: "⇅",
  accounts: "◈",
  settings: "⚙",
  bar: "▌",
  sel: "›",
  dot: "·",
  note: "♪",
  offline: "⊘",
  fail: "✗",
  lt: "‹",
  gt: "›",
};

const ascii: Glyphs = {
  play: ">",
  pause: "|",
  stop: "#",
  heart: "*",
  noheart: "-",
  down: "v",
  warn: "!",
  shuffle: "~",
  repeat: "@",
  vol: "#",
  voloff: ".",
  on: "*",
  off: "o",
  half: "%",
  dia: "+",
  diaOff: "-",
  check: "+",
  search: "?",
  albums: "#",
  artists: "@",
  local: "=",
  lists: "=",
  queue: "=",
  dl: "v",
  review: "^",
  accounts: "&",
  settings: "%",
  bar: "|",
  sel: ">",
  dot: ".",
  note: "~",
  offline: "x",
  fail: "x",
  lt: "<",
  gt: ">",
};

const nerd: Glyphs = {
  ...unicode,
  play: "\u{f04b}", // nf-fa-play
  pause: "\u{f04c}", // nf-fa-pause
  stop: "\u{f04d}", // nf-fa-stop
  heart: "\u{f004}", // nf-fa-heart
  noheart: "\u{f08a}", // nf-fa-heart_o
  down: "\u{f019}", // nf-fa-download
  warn: "\u{f071}", // nf-fa-warning (same as the CLI's status glyph)
  shuffle: "\u{f074}", // nf-fa-random
  repeat: "\u{f01e}", // nf-fa-repeat
  on: "\u{f111}", // nf-fa-circle
  off: "\u{f10c}", // nf-fa-circle_o
  half: "\u{f042}", // nf-fa-adjust
  dia: "\u{f392}", // nf-fa-discord
  diaOff: "\u{f070}", // nf-fa-eye_slash (private mode)
  check: "\u{f00c}", // nf-fa-check
  search: "\u{f002}", // nf-fa-search
  albums: "\u{f0025}", // nf-md-album
  artists: "\u{f007}", // nf-fa-user
  local: "\u{f07b}", // nf-fa-folder
  lists: "\u{f03a}", // nf-fa-list
  queue: "\u{f0cb}", // nf-fa-list_ol
  dl: "\u{f019}", // nf-fa-download
  review: "\u{f0ec}", // nf-fa-exchange
  accounts: "\u{f0c0}", // nf-fa-users
  settings: "\u{f013}", // nf-fa-cog
  note: "\u{f001}", // nf-fa-music
  offline: "\u{f05e}", // nf-fa-ban
  fail: "\u{f00d}", // nf-fa-times
};

export const GLYPHS: Readonly<Record<IconSet, Glyphs>> = { nerd, unicode, ascii };

/**
 * Drawing characters that stay the same in every icon set (DemoSpec §0, §9.2): box drawing, bars and the text cursor
 * work in any terminal font, and the ascii set only replaces symbols that carry meaning.
 */
export const LITERAL = {
  /** Progress bar line and its knob. */
  rule: "━",
  knob: "●",
  /** Download bars: done and remaining cells. */
  blockFull: "█",
  blockEmpty: "░",
  /** Text cursor in inputs (filter, search, palette). */
  cursor: "▏",
  /** Dividers and the scrollbar track. */
  hline: "─",
  vline: "│",
  /** Scrollbar thumb and the selection marker. */
  thumb: "┃",
  /** Half-block album art cell. */
  halfblock: "▀",
  heavy: { tl: "┏", tr: "┓", bl: "┗", br: "┛", h: "━", v: "┃" },
  rounded: { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" },
  arrow: "→",
  ellipsis: "…",
  dash: "—",
  crumbSep: " › ",
  ldquo: "“",
  rdquo: "”",
} as const;
