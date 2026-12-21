import { expect, test } from "bun:test";
import { formatClock, parseClock, parseDuration } from "../../../src/core/time.ts";

test("parseDuration", () => {
  expect(parseDuration("30m")).toBe(1_800_000);
  expect(parseDuration("1h30m")).toBe(5_400_000);
  expect(parseDuration("500ms")).toBe(500);
  expect(parseDuration("1.5s")).toBe(1500);
  expect(parseDuration("")).toBeNull();
  expect(parseDuration("30")).toBeNull();
  expect(parseDuration("30x")).toBeNull();
  expect(parseDuration("m30")).toBeNull();
});

test("parseClock", () => {
  expect(parseClock("83")).toBe(83_000);
  expect(parseClock("1:23")).toBe(83_000);
  expect(parseClock("1:02:03")).toBe(3_723_000);
  expect(parseClock("0:01.5")).toBe(1500);
  expect(parseClock("1:60")).toBeNull();
  expect(parseClock("1.5:00")).toBeNull();
  expect(parseClock("a")).toBeNull();
  expect(parseClock("1:2:3:4")).toBeNull();
});

test("formatClock", () => {
  expect(formatClock(0)).toBe("0:00");
  expect(formatClock(83_999)).toBe("1:23");
  expect(formatClock(3_723_000)).toBe("1:02:03");
  expect(formatClock(-5)).toBe("0:00");
});
