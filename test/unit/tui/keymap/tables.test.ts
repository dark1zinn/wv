import { describe, expect, test } from "bun:test";
import { ACTIONS } from "../../../../src/tui/keymap/actions.ts";
import { KeymapEngine } from "../../../../src/tui/keymap/engine.ts";
import { resolveTable } from "../../../../src/tui/keymap/tables.ts";
import type { ActionId, KeymapName } from "../../../../src/tui/keymap/types.ts";

/** The expected bindings, written out independently of src/tui/keymap/tables.ts. */
const COMMON: [string, ActionId][] = [
  ["?", "help"],
  [":", "palette"],
  ["C-p", "palette"],
  ["/", "filter"],
  ["Esc", "cancel"],
  ["Tab", "focusNext"],
  ["S-Tab", "focusPrev"],
  [">", "next"],
  ["<", "prev"],
  ["]", "seekFwd"],
  ["[", "seekBack"],
  ["+", "volUp"],
  ["=", "volUp"],
  ["-", "volDown"],
  ["m", "mute"],
  ["C-l", "redraw"],
  ["q", "quit"],
  ["Q", "quitAll"],
  ["L", "like"],
  ["s", "shuffle"],
  ["r", "repeat"],
  ["a", "addEnd"],
  ["A", "addNext"],
  ["Enter", "open"],
  ["Up", "up"],
  ["Down", "down"],
  ["PgUp", "pageUp"],
  ["PgDn", "pageDown"],
  ["Home", "top"],
  ["End", "bottom"],
  ["Left", "focusLeft"],
  ["Right", "focusRight"],
  ["Z", "ui.zen"],
];

const GOTO: [string, ActionId][] = [
  ["g s", "view:search"],
  ["g l", "view:liked"],
  ["g p", "view:playlists"],
  ["g q", "view:queue"],
  ["g d", "view:downloads"],
  ["g a", "view:accounts"],
  ["g c", "view:settings"],
  ["g r", "view:sync"],
  ["g b", "view:albums"],
  ["g t", "view:artists"],
  ["g f", "view:local"],
];

const EXTRAS: Record<KeymapName, [string, ActionId][]> = {
  default: [
    ["Space", "toggle"],
    ["Del", "remove"],
    ["C-c", "yank"],
    ["C-v", "pasteAfter"],
    ["S-Up", "extendUp"],
    ["S-Down", "extendDown"],
    ["C-z", "undo"],
    ["C-y", "redo"],
    ["1", "view:search"],
    ["2", "view:liked"],
    ["3", "view:playlists"],
    ["4", "view:queue"],
    ["5", "view:downloads"],
    ["6", "view:accounts"],
    ["7", "view:settings"],
    ["8", "view:sync"],
    ["9", "view:albums"],
    ["0", "view:artists"],
    ["F2", "view:local"],
    ["F3", "searchNext"],
    ["S-F3", "searchPrev"],
    ["i", "toggleInfo"],
    ["l", "lyrics"],
    ["f", "fixMatch"],
    ["D", "download"],
    ["A-Up", "moveUp"],
    ["A-Down", "moveDown"],
    ["P", "discordPrivate"],
  ],
  vim: [
    ["j", "down"],
    ["k", "up"],
    ["C-d", "halfDown"],
    ["C-u", "halfUp"],
    ["C-f", "pageDown"],
    ["C-b", "pageUp"],
    ["g g", "top"],
    ["G", "bottom"],
    ["h", "focusLeft"],
    ["l", "focusRight"],
    ["Space", "toggle"],
    ["d d", "remove"],
    ["x", "remove"],
    ["y y", "yank"],
    ["p", "pasteAfter"],
    ["P", "pasteBefore"],
    ["V", "visual"],
    ["u", "undo"],
    ["C-r", "redo"],
    ["n", "searchNext"],
    ["N", "searchPrev"],
    ["i", "toggleInfo"],
    ["J", "moveDown"],
    ["K", "moveUp"],
    ["\\ l", "lyrics"],
    ["\\ f", "fixMatch"],
    ["\\ d", "download"],
    ["\\ D", "discordPrivate"],
    ...GOTO,
  ],
  helix: [
    ["j", "down"],
    ["k", "up"],
    ["C-d", "halfDown"],
    ["C-u", "halfUp"],
    ["g g", "top"],
    ["g e", "bottom"],
    ["h", "focusLeft"],
    ["l", "focusRight"],
    ["Space p", "toggle"],
    ["Space i", "toggleInfo"],
    ["Space l", "lyrics"],
    ["Space f", "fixMatch"],
    ["Space d", "download"],
    ["Space D", "discordPrivate"],
    ["Space s", "view:search"],
    ["x", "extendLine"],
    ["%", "selectAll"],
    [";", "collapse"],
    ["v", "selectMode"],
    ["d", "remove"],
    ["y", "yank"],
    ["p", "pasteAfter"],
    ["P", "pasteBefore"],
    ["u", "undo"],
    ["U", "redo"],
    ["n", "searchNext"],
    ["N", "searchPrev"],
    ["J", "moveDown"],
    ["K", "moveUp"],
    ...GOTO,
  ],
};

/** Per-keymap help texts that differ from the catalogue. */
const DESCRIPTIONS: Record<KeymapName, [string, string][]> = {
  default: [
    ["Space", "Play / pause"],
    ["Del", "Remove from queue"],
    ["C-c", "Copy (yank)"],
    ["C-v", "Paste into queue"],
    ["S-Up", "Extend selection up"],
    ["F3", "Next match"],
    ["S-F3", "Previous match"],
    ["A-Down", "Move down"],
    ["P", "Discord private mode"],
  ],
  vim: [
    ["p", "Put after"],
    ["P", "Put before"],
    ["V", "Visual line mode"],
  ],
  helix: [
    ["d", "Delete selection"],
    ["p", "Paste after"],
    ["P", "Paste before"],
    ["x", "Select line / extend"],
    ["%", "Select all"],
    [";", "Collapse selection"],
    ["v", "Select mode"],
  ],
};

const fmt = (pairs: [string, ActionId][]) => pairs.map(([k, a]) => `${k} → ${a}`).sort();

describe.each(["default", "vim", "helix"] as const)("%s keymap", (name) => {
  const expected: [string, ActionId][] = [...COMMON, ...EXTRAS[name]];

  test("NORMAL table matches the expected bindings exactly", () => {
    const t = resolveTable(name);
    expect(fmt(t.normal.map((b) => [b.keys.join(" "), b.action]))).toEqual(fmt(expected));
  });

  test("selection-mode keys are d x y a A D L", () => {
    expect(fmt(resolveTable(name).visual.map((b) => [b.keys.join(" "), b.action]))).toEqual(
      fmt([
        ["d", "remove"],
        ["x", "remove"],
        ["y", "yank"],
        ["a", "addEnd"],
        ["A", "addNext"],
        ["D", "download"],
        ["L", "like"],
      ]),
    );
  });

  test.each(expected)("feeding %p dispatches %p", (seq, action) => {
    const e = new KeymapEngine({ keymap: name, setTimer: () => () => {} });
    const out = seq.split(" ").flatMap((k) => e.feed(k));
    expect(out).toEqual([{ action, count: 1 }]);
  });

  test("help descriptions", () => {
    const table = new KeymapEngine({ keymap: name }).table();
    for (const [seq, desc] of DESCRIPTIONS[name]) {
      const entry = table.find((t) => t.layer === "normal" && t.keys.join(" ") === seq);
      expect({ seq, desc: entry?.description }).toEqual({ seq, desc });
    }
  });
});

test("COMMON descriptions match the expected ones", () => {
  expect(ACTIONS.seekBack.description).toBe("Seek −10 s");
  expect(ACTIONS.quit.description).toBe("Quit TUI (daemon keeps playing)");
  expect(ACTIONS.quitAll.description).toBe("Quit and stop daemon");
  expect(ACTIONS.filter.description).toBe("Filter / search");
  expect(ACTIONS.cancel.description).toBe("Cancel / close");
  expect(ACTIONS.addNext.description).toBe("Play next");
});

test("help lists the shared keys first and keeps duplicates", () => {
  const table = new KeymapEngine({ keymap: "default" }).table();
  expect(table[0]).toEqual({ keys: ["?"], action: "help", description: "Help", layer: "normal" });
  expect(table.filter((t) => t.action === "volUp").map((t) => t.keys)).toEqual([["+"], ["="]]);
});
