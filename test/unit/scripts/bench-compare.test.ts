import { expect, test } from "bun:test";
import { compare } from "../../../scripts/bench/compare.ts";
import type { Result } from "../../../scripts/bench/report.ts";

const ms = (metric: string, value: number, budget?: number): Result => ({
  bench: "x",
  metric,
  value,
  unit: "ms",
  ...(budget === undefined ? {} : { budget }),
});
const problems = (before: Result[][], after: Result[][]) =>
  Object.fromEntries(compare(before, after).map((r) => [r.metric, r.problem]));

test("a clearly slower result is a regression; noise in one run or in tiny values isn't", () => {
  const before = [[ms("next p95", 12), ms("frame p50", 0.2), ms("search p95", 20)]];
  expect(
    problems(before, [
      [ms("next p95", 30), ms("frame p50", 0.9), ms("search p95", 28)],
      [ms("next p95", 25), ms("frame p50", 0.8), ms("search p95", 45)],
    ]),
  ).toEqual({ "next p95": "2.1× the previous commit", "frame p50": null, "search p95": null });
});

test("without an earlier result only a value far over its budget fails; single worst cases never do", () => {
  expect(
    problems([], [[ms("search p95", 41, 20), ms("next p95", 100, 60), ms("frame max", 900, 16)]]),
  ).toEqual({ "search p95": "more than 2× its budget", "next p95": null });
});
