/** Measurements, budgets and how they're printed. */

export interface Result {
  /** Bench group the result belongs to (`--only` names). */
  bench: string;
  metric: string;
  value: number;
  unit: "ms" | "%" | "MiB";
  /** Upper bound (inclusive) from docs/performance.md; absent: reported only. */
  budget?: number;
  /** Runs or samples behind the value. */
  n?: number;
  note?: string;
}

/** Nearest-rank percentile of unsorted samples. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return Number.NaN;
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

/** p50 / p95 / max results for one set of timings; `budgets` names which of them have a budget. */
export function timings(
  bench: string,
  metric: string,
  samples: readonly number[],
  budgets: { p50?: number; p95?: number; max?: number } = {},
  note?: string,
): Result[] {
  const n = samples.length;
  const rows: Result[] = [
    { bench, metric: `${metric} p50`, value: percentile(samples, 50), unit: "ms", n },
    { bench, metric: `${metric} p95`, value: percentile(samples, 95), unit: "ms", n },
    { bench, metric: `${metric} max`, value: Math.max(...samples), unit: "ms", n },
  ];
  const keys = ["p50", "p95", "max"] as const;
  rows.forEach((r, i) => {
    const b = budgets[keys[i]!];
    if (b !== undefined) r.budget = b;
  });
  if (note) rows[0]!.note = note;
  return rows;
}

export function missed(r: Result): boolean {
  return r.budget !== undefined && !(r.value <= r.budget);
}

function fmt(value: number, unit: Result["unit"]): string {
  if (Number.isNaN(value)) return "n/a";
  const digits = unit === "%" ? 2 : value < 10 ? 2 : value < 100 ? 1 : 0;
  return `${value.toFixed(digits)} ${unit}`;
}

/** A plain-text table: metric, result, budget, verdict, notes. */
export function table(results: readonly Result[]): string {
  const rows = results.map((r) => [
    r.metric,
    fmt(r.value, r.unit),
    r.budget === undefined ? "" : `≤ ${fmt(r.budget, r.unit)}`,
    r.budget === undefined ? "" : missed(r) ? "MISS" : "ok",
    [r.n === undefined ? "" : `n=${r.n}`, r.note ?? ""].filter(Boolean).join("; "),
  ]);
  const head = ["metric", "result", "budget", "", "notes"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === 1 || i === 2 ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}
