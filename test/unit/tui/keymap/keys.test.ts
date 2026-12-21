import { describe, expect, test } from "bun:test";
import {
  displayKey,
  displaySeq,
  isKey,
  keyFromEvent,
  keysFromEvent,
  LEADER,
  parseKey,
  parseSeq,
} from "../../../../src/tui/keymap/keys.ts";
import { resolveTable } from "../../../../src/tui/keymap/tables.ts";
import { KEYMAP_NAMES, type KeyEventLike } from "../../../../src/tui/keymap/types.ts";

const ev = (name: string, o: Partial<KeyEventLike> = {}): KeyEventLike => ({
  name,
  ctrl: false,
  meta: false,
  shift: false,
  sequence: name.length === 1 ? name : "",
  ...o,
});

describe("keyFromEvent", () => {
  test.each<[string, KeyEventLike, string | null]>([
    ["plain letter", ev("j"), "j"],
    ["uppercase letter carries shift", ev("l", { shift: true, sequence: "L" }), "L"],
    ["kitty-style shift without sequence", ev("d", { shift: true, sequence: "" }), "D"],
    ["shifted symbol uses the sequence", ev("/", { shift: true, sequence: "?" }), "?"],
    ["symbol", ev(">", { sequence: ">" }), ">"],
    ["non-ASCII letter", ev("é"), "é"],
    ["Ctrl letter", ev("p", { ctrl: true, sequence: "\x10" }), "C-p"],
    ["Ctrl+Shift letter is ignored", ev("p", { ctrl: true, shift: true }), null],
    ["Alt letter (legacy ESC prefix)", ev("x", { meta: true, sequence: "\x1bx" }), "A-x"],
    ["Alt+Shift letter", ev("X", { meta: true, shift: true, sequence: "\x1bX" }), "A-X"],
    ["Ctrl+Alt letter", ev("x", { ctrl: true, meta: true, sequence: "\x1b\x18" }), "C-A-x"],
    ["Alt-Up", ev("up", { meta: true, sequence: "\x1b[1;3A" }), "A-Up"],
    ["Shift-Down", ev("down", { shift: true, sequence: "\x1b[1;2B" }), "S-Down"],
    ["F3", ev("f3", { sequence: "\x1bOR" }), "F3"],
    ["Shift-F3", ev("f3", { shift: true, sequence: "\x1b[1;2R" }), "S-F3"],
    ["F12", ev("f12"), "F12"],
    ["Shift-Tab", ev("tab", { shift: true, sequence: "\x1b[Z" }), "S-Tab"],
    ["Tab", ev("tab", { sequence: "\t" }), "Tab"],
    ["Delete", ev("delete", { sequence: "\x1b[3~" }), "Del"],
    ["PgUp", ev("pageup", { sequence: "\x1b[5~" }), "PgUp"],
    ["PgDn", ev("pagedown", { sequence: "\x1b[6~" }), "PgDn"],
    ["Home", ev("home"), "Home"],
    ["Return", ev("return", { sequence: "\r" }), "Enter"],
    ["legacy enter alias", ev("enter"), "Enter"],
    ["Escape", ev("escape", { sequence: "\x1b" }), "Esc"],
    ["Backspace", ev("backspace", { sequence: "\x7f" }), "BS"],
    ["Space", ev("space", { sequence: " " }), "Space"],
    ["Shift-Space is Space", ev("space", { shift: true, sequence: " " }), "Space"],
    ["Ctrl-Space", ev("space", { ctrl: true }), "C-Space"],
    ["Ctrl-L", ev("l", { ctrl: true, sequence: "\x0c" }), "C-l"],
    ["key release", ev("j", { eventType: "release" }), null],
    ["key repeat still counts", ev("j", { eventType: "repeat" }), "j"],
    ["Super chord", ev("j", { super: true }), null],
    ["multi-char paste-like sequence", ev("unknown", { sequence: "ab" }), null],
    ["bare control byte", ev("unknown", { sequence: "\x01" }), null],
  ])("%s", (_, e, want) => {
    expect(keyFromEvent(e)).toBe(want);
  });
});

describe("parseKey", () => {
  test.each<[string, string | null]>([
    ["j", "j"],
    ["G", "G"],
    ["C-n", "C-n"],
    ["Ctrl-n", "C-n"],
    ["C-P", "C-p"],
    ["ctrl-shift-p", null],
    ["A-Up", "A-Up"],
    ["alt-up", "A-Up"],
    ["M-x", "A-x"],
    ["S-Tab", "S-Tab"],
    ["shift-f3", "S-F3"],
    ["S-a", "A"],
    ["S-1", null],
    ["C--", "C--"],
    ["-", "-"],
    [" ", "Space"],
    ["space", "Space"],
    ["S-Space", "Space"],
    ["pgup", "PgUp"],
    ["PgDn", "PgDn"],
    ["pagedown", "PgDn"],
    ["del", "Del"],
    ["esc", "Esc"],
    ["CR", "Enter"],
    ["\\", "\\"],
    ["bogus", null],
    ["", null],
  ])("%p → %p", (s, want) => {
    expect(parseKey(s)).toBe(want);
  });

  test("parseSeq splits on spaces and keeps <leader>", () => {
    expect(parseSeq("g g")).toEqual(["g", "g"]);
    expect(parseSeq("<leader> l")).toEqual([LEADER, "l"]);
    expect(parseSeq("<Leader>  ctrl-x")).toEqual([LEADER, "C-x"]);
    expect(parseSeq(" ")).toEqual(["Space"]);
    expect(parseSeq("g bogus")).toBeNull();
    expect(parseSeq("")).toBeNull();
  });

  test("every built-in binding uses normalized keys", () => {
    for (const name of KEYMAP_NAMES) {
      const t = resolveTable(name);
      for (const b of [...t.normal, ...t.visual])
        for (const k of b.keys) expect({ name, k, ok: isKey(k) }).toEqual({ name, k, ok: true });
    }
  });

  test("display forms", () => {
    expect(displayKey("C-p")).toBe("Ctrl-P");
    expect(displayKey("S-Tab")).toBe("Shift-Tab");
    expect(displayKey("A-Up")).toBe("Alt-Up");
    expect(displayKey("S-F3")).toBe("Shift-F3");
    expect(displayKey("C--")).toBe("Ctrl--");
    expect(displayKey("j")).toBe("j");
    expect(displaySeq(["\\", "l"])).toBe("\\ l");
    expect(displaySeq(["Space", "p"])).toBe("Space p");
  });
});

test("a legacy ESC ESC burst (Alt-Esc) counts as two Esc presses", () => {
  expect(keysFromEvent(ev("escape", { meta: true, sequence: "\x1b\x1b" }))).toEqual(["Esc", "Esc"]);
  expect(keysFromEvent(ev("escape", { sequence: "\x1b" }))).toEqual(["Esc"]);
  expect(keysFromEvent(ev("j", { sequence: "j" }))).toEqual(["j"]);
});
