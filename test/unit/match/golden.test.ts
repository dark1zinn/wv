import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import * as v from "valibot";
import { rankCandidates, THRESHOLDS } from "../../../src/core/match/score.ts";

const DIR = new URL("../../fixtures/matcher/", import.meta.url);
const BASELINE_FILE = "baseline.json";
const MIN_PRECISION = 0.9;
const TOLERANCE = 0.005;

const ArtistRef = v.object({ id: v.optional(v.string()), name: v.string() });
const Track = v.object({
  provider: v.literal("ytmusic"),
  id: v.string(),
  title: v.string(),
  artists: v.array(ArtistRef),
  album: v.optional(
    v.object({
      id: v.optional(v.string()),
      name: v.string(),
      year: v.optional(v.number()),
      trackNo: v.optional(v.number()),
      discNo: v.optional(v.number()),
    }),
  ),
  durationMs: v.pipe(v.number(), v.minValue(1)),
  isrc: v.optional(v.string()),
  explicit: v.optional(v.boolean()),
  kind: v.optional(v.picklist(["song", "video", "upload", "episode"])),
});
const Case = v.object({
  id: v.string(),
  tags: v.array(v.string()),
  target: v.object({
    title: v.string(),
    artists: v.array(v.string()),
    album: v.optional(v.nullable(v.string())),
    durationMs: v.number(),
    isrc: v.optional(v.nullable(v.string())),
  }),
  candidates: v.array(Track),
  /** The preferred correct candidate, or null when none is the target recording. */
  expected: v.nullable(v.string()),
  /** Other candidates that are the same recording (e.g. the single and album uploads of one master). */
  acceptable: v.optional(v.array(v.string())),
  note: v.optional(v.string()),
});
const Fixture = v.object({ schema: v.literal(1), cases: v.array(Case) });
const Baseline = v.object({ precisionAt1: v.number(), accuracy: v.number(), cases: v.number() });

type GoldenCase = v.InferOutput<typeof Case>;

const files = readdirSync(DIR).filter((f) => f.endsWith(".json") && f !== BASELINE_FILE);
const cases: GoldenCase[] = [];
for (const f of files) {
  cases.push(...v.parse(Fixture, await Bun.file(new URL(f, DIR)).json()).cases);
}

interface Outcome {
  c: GoldenCase;
  predicted: string | null;
  correct: boolean;
  score: number | null;
}

function evaluate(c: GoldenCase): Outcome {
  const best = rankCandidates(c.target, c.candidates)[0];
  const predicted = best !== undefined && best.score >= THRESHOLDS.flag ? best.candidate.id : null;
  const correct =
    predicted === null
      ? c.expected === null
      : predicted === c.expected || (c.acceptable ?? []).includes(predicted);
  return { c, predicted, correct, score: best?.score ?? null };
}

interface Metrics {
  cases: number;
  predicted: number;
  precisionAt1: number;
  accuracy: number;
}

function metrics(outcomes: Outcome[]): Metrics {
  const predicted = outcomes.filter((o) => o.predicted !== null);
  return {
    cases: outcomes.length,
    predicted: predicted.length,
    precisionAt1:
      predicted.length === 0 ? 1 : predicted.filter((o) => o.correct).length / predicted.length,
    accuracy: outcomes.filter((o) => o.correct).length / outcomes.length,
  };
}

function describeTrack(c: GoldenCase, id: string | null): string {
  if (id === null) return "∅";
  const t = c.candidates.find((x) => x.id === id);
  return t === undefined
    ? id
    : `${id} ${t.kind ?? "?"} "${t.title}" — ${t.artists.map((a) => a.name).join(", ")} (${Math.round(t.durationMs / 1000)}s)`;
}

function report(outcomes: Outcome[]): string {
  const byTag: Record<string, Outcome[]> = {};
  for (const o of outcomes) {
    for (const tag of [...o.c.tags, o.c.expected === null ? "expected-null" : "expected-match"]) {
      (byTag[tag] ??= []).push(o);
    }
  }
  const pct = (x: number): string => (100 * x).toFixed(1).padStart(5);
  const lines = Object.entries(byTag)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tag, os]) => {
      const m = metrics(os);
      return `  ${tag.padEnd(16)} n=${String(m.cases).padStart(3)}  p@1 ${pct(m.precisionAt1)}%  acc ${pct(m.accuracy)}%`;
    });
  const misses = outcomes
    .filter((o) => !o.correct)
    .map(
      (o) =>
        `  ${o.c.id} [${o.c.tags.join(",")}] ${o.c.target.artists.join(", ")} — ${o.c.target.title} (${Math.round(o.c.target.durationMs / 1000)}s)\n` +
        `      predicted ${describeTrack(o.c, o.predicted)} score=${o.score?.toFixed(3) ?? "-"}\n` +
        `      expected  ${describeTrack(o.c, o.c.expected)}`,
    );
  return ["per tag:", ...lines, `misses (${misses.length}):`, ...misses].join("\n");
}

test("golden set is labeled and large enough", () => {
  const unlabeled = cases.filter((c) => c.expected === "UNLABELED").map((c) => c.id);
  expect(unlabeled).toEqual([]);
  expect(cases.length).toBeGreaterThanOrEqual(200);
  const ids = cases.map((c) => c.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const c of cases) {
    const known = c.candidates.map((t) => t.id);
    for (const id of [c.expected, ...(c.acceptable ?? [])]) {
      if (id !== null && !known.includes(id))
        throw new Error(`${c.id}: label ${id} is not a candidate`);
    }
  }
});

test("matcher precision@1 and accuracy hold the baseline", async () => {
  const outcomes = cases.map(evaluate);
  const m = metrics(outcomes);
  const baseline = v.parse(Baseline, await Bun.file(new URL(BASELINE_FILE, DIR)).json());
  const summary = `precision@1 ${m.precisionAt1.toFixed(4)} (baseline ${baseline.precisionAt1}), accuracy ${m.accuracy.toFixed(4)} (baseline ${baseline.accuracy}), cases ${m.cases}, predicted ${m.predicted}`;
  if (process.env.WV_GOLDEN_REPORT === "1") console.log(`${summary}\n${report(outcomes)}`);
  const ok =
    m.precisionAt1 >= MIN_PRECISION &&
    m.precisionAt1 >= baseline.precisionAt1 - TOLERANCE &&
    m.accuracy >= baseline.accuracy - TOLERANCE;
  if (!ok) throw new Error(`golden set regressed: ${summary}\n${report(outcomes)}`);
});
