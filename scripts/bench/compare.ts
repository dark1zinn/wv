import type { Result } from "./report.ts";

/** Comparing the bench of a change with the bench of the commit before it, run on the same machine (bench-ci.ts). */

/** Worse by this factor is a regression… */
const FACTOR = 1.5;
/** …if it's also more than this, so a fast result can't fail on noise. */
const SLACK: Record<Result["unit"], number> = { ms: 2, MiB: 15, "%": 0.5 };
/** CI machines are slower than the one the budgets are for (docs/performance.md). */
const BUDGET_FACTOR = 2;

export interface Comparison {
  metric: string;
  unit: Result["unit"];
  before: number | null;
  after: number;
  budget: number | null;
  /** Why it fails; null when it's fine. */
  problem: string | null;
}

/** The best value of each metric over several runs: noise only ever makes a result worse. */
export function best(runs: readonly (readonly Result[])[]): Map<string, Result> {
  const out = new Map<string, Result>();
  for (const r of runs.flat()) {
    // A single slow frame or call says more about the machine than about wv.
    if (r.metric.endsWith(" max")) continue;
    const seen = out.get(r.metric);
    if (!seen || r.value < seen.value) out.set(r.metric, r);
  }
  return out;
}

export function compare(
  before: readonly (readonly Result[])[],
  after: readonly (readonly Result[])[],
): Comparison[] {
  const old = best(before);
  return [...best(after).values()].map((r) => {
    const was = old.get(r.metric)?.value ?? null;
    let problem: string | null = null;
    if (was !== null && r.value > was * FACTOR && r.value > was + SLACK[r.unit])
      problem = `${(r.value / was).toFixed(1)}× the previous commit`;
    else if (r.budget !== undefined && r.value > r.budget * BUDGET_FACTOR)
      problem = `more than ${BUDGET_FACTOR}× its budget`;
    return {
      metric: r.metric,
      unit: r.unit,
      before: was,
      after: r.value,
      budget: r.budget ?? null,
      problem,
    };
  });
}

/** A Markdown table, for the terminal and GitHub's job summary. */
export function markdown(rows: readonly Comparison[]): string {
  const num = (n: number | null, unit: string) => (n === null ? "" : `${n.toFixed(2)} ${unit}`);
  return [
    "| Metric | Before | After | Budget | |",
    "| --- | ---: | ---: | ---: | --- |",
    ...rows.map(
      (r) =>
        `| ${r.metric} | ${num(r.before, r.unit)} | ${num(r.after, r.unit)} | ${num(r.budget, r.unit)} | ${r.problem ? `✗ ${r.problem}` : "ok"} |`,
    ),
  ].join("\n");
}
