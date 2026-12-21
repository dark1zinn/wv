import { expect, test } from "bun:test";
import {
  fmtDuration,
  fmtLong,
  fmtTime,
  fuzzy,
  pad,
  padL,
  truncEnd,
  truncMiddle,
  wrapWords,
} from "../../../src/tui/text.ts";

test("truncEnd cuts by cells with …", () => {
  expect(truncEnd("Harbor Lights", 20)).toBe("Harbor Lights");
  expect(truncEnd("Harbor Lights", 8)).toBe("Harbor …");
  expect(truncEnd("abc", 3)).toBe("abc");
  expect(truncEnd("abcd", 1)).toBe("…");
  expect(truncEnd("abcd", 0)).toBe("");
});

test("truncEnd never splits a wide character or a grapheme", () => {
  expect(truncEnd("漢字テスト", 5)).toBe("漢字…");
  expect(Bun.stringWidth(truncEnd("漢字テスト", 4))).toBeLessThanOrEqual(4);
  expect(truncEnd("e\u0301e\u0301e\u0301", 2)).toBe("e\u0301…");
  expect(truncEnd("👍🏽👍🏽👍🏽", 3)).toBe("👍🏽…");
});

test("truncMiddle keeps the start and the (longer) end of a path", () => {
  const p = "/music/Lumen Harbor/Tidal Memory (2024)/01 - Saltwater Lines.opus";
  const t = truncMiddle(p, 40);
  expect(Bun.stringWidth(t)).toBe(40);
  expect(t).toStartWith("/music/Lumen ");
  expect(t).toEndWith("Saltwater Lines.opus");
  expect(t).toContain("…");
  expect(truncMiddle("short", 10)).toBe("short");
  expect(truncMiddle("abcdef", 1)).toBe("…");
});

test("pad and padL give exact widths, with wide characters", () => {
  expect(pad("ab", 4)).toBe("ab  ");
  expect(pad("abcdef", 4)).toBe("abc…");
  expect(pad("漢字", 5)).toBe("漢字 ");
  expect(Bun.stringWidth(pad("漢字漢字", 5))).toBe(5);
  expect(padL(7, 3)).toBe("  7");
  expect(padL("12345", 3)).toBe("12…");
});

test("fmtTime: m:ss, h:mm:ss over an hour, never negative", () => {
  expect(fmtTime(0)).toBe("0:00");
  expect(fmtTime(9_999)).toBe("0:09");
  expect(fmtTime(214_000)).toBe("3:34");
  expect(fmtTime(3_599_999)).toBe("59:59");
  expect(fmtTime(3_600_000)).toBe("1:00:00");
  expect(fmtTime(3_725_000)).toBe("1:02:05");
  expect(fmtTime(-5)).toBe("0:00");
  expect(fmtTime(Number.NaN)).toBe("0:00");
});

test("fmtLong: minutes, then hours and minutes", () => {
  expect(fmtLong(42 * 60_000)).toBe("42 min");
  expect(fmtLong(65 * 60_000)).toBe("1 h 5 min");
  expect(fmtLong(29_000)).toBe("0 min");
  expect(fmtLong(59 * 60_000 + 40_000)).toBe("1 h 0 min");
});

test("fuzzy: subsequence match with word-start and run bonuses", () => {
  expect(fuzzy("", "anything")).toBe(1);
  expect(fuzzy("xyz", "Velvet Hours")).toBe(0);
  expect(fuzzy("vh", "Velvet Hours")).toBeGreaterThan(0);
  // Case-insensitive.
  expect(fuzzy("VELV", "velvet")).toBe(fuzzy("velv", "Velvet"));
  // A run beats scattered letters; word starts beat mid-word.
  expect(fuzzy("vel", "Velvet")).toBeGreaterThan(fuzzy("vel", "vXeXl"));
  expect(fuzzy("h", "Velvet Hours")).toBeGreaterThan(fuzzy("h", "Thou"));
  // Separators other than spaces start words too (palette labels like "Go to Sync review", paths).
  expect(fuzzy("s", "a/s")).toBe(fuzzy("s", "a s"));
  // Order matters.
  expect(fuzzy("ba", "ab")).toBe(0);
});

test("wrapWords wraps at word boundaries and splits words longer than a line", () => {
  expect(wrapWords("Opened a browser window for login", 12)).toEqual([
    "Opened a",
    "browser",
    "window for",
    "login",
  ]);
  expect(wrapWords("abcdefghij xy", 4)).toEqual(["abcd", "efgh", "ij", "xy"]);
  expect(wrapWords("one\n\ntwo", 10)).toEqual(["one", "", "two"]);
  expect(wrapWords("漢字漢字", 3)).toEqual(["漢", "字", "漢", "字"]);
  // A wide character on a 1-cell line still makes progress.
  expect(wrapWords("漢字", 1)).toEqual(["漢", "字"]);
  expect(wrapWords("anything", 0)).toEqual([]);
});

test("invisible fillers and zero-width marks can't shift the columns after them", () => {
  const blank = "\u3164".repeat(30);
  expect(pad(blank, 10)).toBe(" ".repeat(10));
  expect(pad(` Liked songs `, 15)).toBe(" Liked songs   ");
  expect(Bun.stringWidth(pad(`a\u200bb\u202ec\u0007`, 5))).toBe(5);
  expect(pad("a\u200bb\u202ec", 5)).toBe("abc  ");
  // Emoji sequences keep their joiner.
  expect(truncEnd("👩\u200d💻 code", 20)).toBe("👩\u200d💻 code");
});

test("list durations always fit 5 cells", () => {
  expect(fmtDuration(142_000)).toBe("2:22");
  expect(fmtDuration(59 * 60_000 + 59_000)).toBe("59:59");
  expect(fmtDuration(2 * 3_600_000 + 22 * 60_000 + 5_000)).toBe("2h22m");
  expect(fmtDuration(12 * 3_600_000)).toBe("12h");
});
