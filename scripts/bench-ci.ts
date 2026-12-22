#!/usr/bin/env bun
/**
 * Fails when a change makes wv clearly slower: `bun scripts/bench-ci.ts --base <commit>`. Builds and benches that
 * commit and the current sources in turns on this machine, and compares the best results. A regression has to show
 * again in extra rounds. Without a usable base only the budgets are checked. docs/performance.md explains the limits.
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";
import { type Comparison, compare, markdown } from "./bench/compare.ts";
import type { Result } from "./bench/report.ts";

const ROUNDS = 2;
const EXTRA_ROUNDS = 2;
const BINARY = `dist/wv-${process.platform}-${process.arch}`;

const { values } = parseArgs({ options: { base: { type: "string" } } });
const repo = resolve(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "wv-bench-base-"));

/** A copy of `commit`, built; null when the commit isn't there (a rewritten branch) or doesn't build. */
async function checkout(commit: string): Promise<string | null> {
  const tar = join(dir, "base.tar");
  const base = join(dir, "base");
  const found = await $`git archive --format=tar --prefix=base/ -o ${tar} ${commit}`
    .cwd(repo)
    .nothrow();
  if (found.exitCode !== 0) return null;
  await $`tar xf ${tar} -C ${dir}`;
  const built = await $`bun install --frozen-lockfile && bun scripts/build.ts`
    .cwd(base)
    .quiet()
    .nothrow();
  if (built.exitCode === 0) return base;
  console.error(built.stderr.toString());
  return null;
}

async function bench(cwd: string): Promise<Result[]> {
  // Idle sampling takes a minute and shared machines blur it; everything else runs.
  const only = "cli,start,next,search,track-change,tui";
  const r = await $`bun scripts/bench.ts --json --no-fail --only ${only} --binary ${BINARY}`
    .cwd(cwd)
    .quiet();
  return (r.json() as { results: Result[] }).results;
}

const before: Result[][] = [];
const after: Result[][] = [];
async function rounds(n: number, base: string | null): Promise<Comparison[]> {
  for (let i = 0; i < n; i++) {
    console.error(`· round ${after.length + 1}`);
    if (base) before.push(await bench(base));
    after.push(await bench(repo));
  }
  return compare(before, after);
}

try {
  const base = values.base ? await checkout(values.base) : null;
  if (!base) console.error("no earlier commit to compare with; checking the budgets only");
  let rows = await rounds(ROUNDS, base);
  if (rows.some((r) => r.problem)) rows = await rounds(EXTRA_ROUNDS, base);
  const text = markdown(rows);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Speed\n\n${text}\n`);
  const bad = rows.filter((r) => r.problem);
  for (const r of bad) console.error(`✗ ${r.metric}: ${r.problem}`);
  process.exitCode = bad.length ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
