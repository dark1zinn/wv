import { expect, test } from "bun:test";
import { GLYPHS, type GlyphRole, LITERAL } from "../../../src/tui/theme/glyphs.ts";

test("every set defines the same roles, one cell each", () => {
  const roles = Object.keys(GLYPHS.unicode).sort();
  for (const set of Object.values(GLYPHS)) {
    expect(Object.keys(set).sort()).toEqual(roles);
    for (const g of Object.values(set)) expect(Bun.stringWidth(g)).toBe(1);
  }
});

test("unicode and ascii match the demo's icon table (DemoSpec §9.2)", () => {
  const pairs: [GlyphRole, string, string][] = [
    ["play", "▶", ">"],
    ["pause", "‖", "|"],
    ["stop", "■", "#"],
    ["heart", "♥", "*"],
    ["down", "↓", "v"],
    ["warn", "⚠", "!"],
    ["shuffle", "⇄", "~"],
    ["repeat", "↻", "@"],
    ["vol", "▮", "#"],
    ["voloff", "▯", "."],
    ["on", "●", "*"],
    ["off", "○", "o"],
    ["half", "◐", "%"],
    ["dia", "◆", "+"],
    ["diaOff", "◇", "-"],
    ["check", "✓", "+"],
    ["search", "⌕", "?"],
    ["queue", "≡", "="],
    ["dl", "⤓", "v"],
    ["review", "⇅", "^"],
    ["accounts", "◈", "&"],
    ["settings", "⚙", "%"],
    ["bar", "▌", "|"],
    ["sel", "›", ">"],
    ["dot", "·", "."],
    ["offline", "⊘", "x"],
    ["fail", "✗", "x"],
    ["lt", "‹", "<"],
    ["gt", "›", ">"],
  ];
  for (const [role, u, a] of pairs) {
    expect(GLYPHS.unicode[role]).toBe(u);
    expect(GLYPHS.ascii[role]).toBe(a);
  }
});

test("ascii is plain ASCII; nerd differs from unicode only where a font icon helps", () => {
  for (const g of Object.values(GLYPHS.ascii)) expect(g).toMatch(/^[\x20-\x7e]$/);
  expect(GLYPHS.nerd.play).not.toBe(GLYPHS.unicode.play);
  expect(GLYPHS.nerd.vol).toBe(GLYPHS.unicode.vol);
  expect(GLYPHS.nerd.dot).toBe(GLYPHS.unicode.dot);
});

test("state glyphs never share a shape within a set (never colour-only, §9.3)", () => {
  for (const set of Object.values(GLYPHS)) {
    expect(set.heart).not.toBe(set.noheart);
    const states = [set.play, set.pause, set.down, set.offline, set.warn];
    expect(new Set(states).size).toBe(states.length);
  }
});

test("literal drawing characters", () => {
  expect(LITERAL.heavy).toEqual({ tl: "┏", tr: "┓", bl: "┗", br: "┛", h: "━", v: "┃" });
  expect(LITERAL.rounded).toEqual({ tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" });
  expect([
    LITERAL.rule,
    LITERAL.knob,
    LITERAL.blockFull,
    LITERAL.blockEmpty,
    LITERAL.cursor,
  ]).toEqual(["━", "●", "█", "░", "▏"]);
});
