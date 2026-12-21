import { describe, expect, test } from "bun:test";
import { parseLrc } from "../../../src/core/lyrics/lrc.ts";

describe("parseLrc", () => {
  test("reads timestamps of every precision and skips metadata tags", () => {
    const lrc = [
      "[ar:Some Artist]",
      "[ti:Some Song]",
      "[length: 03:20]",
      "[00:01.5]first",
      "[00:02.05] second ",
      "[00:03.123]third",
      "[01:04]fourth",
      "[00:05:20]fifth",
    ].join("\n");
    expect(parseLrc(lrc)).toEqual([
      { atMs: 1500, text: "first" },
      { atMs: 2050, text: "second" },
      { atMs: 3123, text: "third" },
      { atMs: 5200, text: "fifth" },
      { atMs: 64_000, text: "fourth" },
    ]);
  });

  test("a line with several timestamps appears at each, sorted with the rest", () => {
    const lrc = "[00:10.00][00:30.00]chorus\r\n[00:20.00]verse";
    expect(parseLrc(lrc)).toEqual([
      { atMs: 10_000, text: "chorus" },
      { atMs: 20_000, text: "verse" },
      { atMs: 30_000, text: "chorus" },
    ]);
  });

  test("keeps timed blank lines as empty text and drops untimed lines", () => {
    expect(parseLrc("[00:01.00]a\n[00:02.00]\n\nstray words\n[00:03.00] b")).toEqual([
      { atMs: 1000, text: "a" },
      { atMs: 2000, text: "" },
      { atMs: 3000, text: "b" },
    ]);
  });

  test("a positive offset shows lines sooner, a negative one later, never before 0", () => {
    expect(parseLrc("[offset:+500]\n[00:00.20]a\n[00:02.00]b")).toEqual([
      { atMs: 0, text: "a" },
      { atMs: 1500, text: "b" },
    ]);
    // The tag counts wherever it appears.
    expect(parseLrc("[00:02.00]b\n[offset:-250]")).toEqual([{ atMs: 2250, text: "b" }]);
  });

  test("strips enhanced-LRC word timings", () => {
    expect(parseLrc("[00:01.00]<00:01.00>one <00:01.50>two")).toEqual([
      { atMs: 1000, text: "one two" },
    ]);
  });

  test("text without any timestamp yields nothing", () => {
    expect(parseLrc("just plain lyrics\nwith two lines")).toEqual([]);
  });
});
