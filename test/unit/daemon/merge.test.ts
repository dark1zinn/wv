import { describe, expect, test } from "bun:test";
import {
  isEmptyPlan,
  type MergeInput,
  type MergePlan,
  mergePlaylists,
  type SideItem,
  type SideOps,
} from "../../../src/daemon/sync/merge.ts";

const BASE_AT = 1_800_000_000_000;
const OLD = BASE_AT - 1000;
const NEW = BASE_AT + 1000;

/** Rows with an old (pre-base) `addedAt` unless given as `[id, addedAt]`. */
function side(...items: (number | [number, number | null])[]): SideItem[] {
  return items.map((it) =>
    typeof it === "number" ? { trackId: it, addedAt: OLD } : { trackId: it[0], addedAt: it[1] },
  );
}

const none: SideOps = { add: [], remove: [] };

/** Applies ops the way providers do: delete every row of removed tracks, append adds. */
function apply(items: SideItem[], ops: SideOps, at: number): SideItem[] {
  const removed = new Set(ops.remove);
  return [
    ...items.filter((it) => !removed.has(it.trackId)),
    ...ops.add.map((trackId) => ({ trackId, addedAt: at })),
  ];
}

const ids = (items: SideItem[]): Set<number> => new Set(items.map((it) => it.trackId));

describe("mergePlaylists, mirror first run", () => {
  test("unions both sides, primary order first, no removes", () => {
    const plan = mergePlaylists({
      mode: "mirror",
      base: null,
      baseAt: null,
      primary: side(1, 2, 3),
      secondary: side(4, 2, 5),
    });
    expect(plan).toEqual({
      result: [1, 2, 3, 4, 5],
      primary: { add: [4, 5], remove: [] },
      secondary: { add: [1, 3], remove: [] },
    });
  });

  test("identical sides plan nothing", () => {
    const plan = mergePlaylists({
      mode: "mirror",
      base: null,
      baseAt: null,
      primary: side(1, 2),
      secondary: side(2, 1),
    });
    expect(plan.result).toEqual([1, 2]);
    expect(isEmptyPlan(plan)).toBe(true);
  });
});

describe("mergePlaylists, mirror with base", () => {
  const run = (primary: SideItem[], secondary: SideItem[], base = [1, 2, 3]): MergePlan =>
    mergePlaylists({ mode: "mirror", base, baseAt: BASE_AT, primary, secondary });

  test("adds on either side reach the other", () => {
    const plan = run(side(1, 2, 3, 4), side(5, 1, 2, 3));
    expect(plan).toEqual({
      result: [1, 2, 3, 4, 5],
      primary: { add: [5], remove: [] },
      secondary: { add: [4], remove: [] },
    });
  });

  test("a removal on one side removes it from the other", () => {
    const plan = run(side(1, 3), side(1, 2, 3));
    expect(plan).toEqual({
      result: [1, 3],
      primary: none,
      secondary: { add: [], remove: [2] },
    });
  });

  test("removal on the secondary reaches the primary", () => {
    const plan = run(side(1, 2, 3), side(1, 2));
    expect(plan).toEqual({
      result: [1, 2],
      primary: { add: [], remove: [3] },
      secondary: none,
    });
  });

  test("both sides removing the same item plans nothing", () => {
    const plan = run(side(1, 3), side(3, 1));
    expect(plan.result).toEqual([1, 3]);
    expect(isEmptyPlan(plan)).toBe(true);
  });

  test("both sides adding the same item plans nothing", () => {
    const plan = run(side(1, 2, 3, 9), side(9, 1, 2, 3));
    expect(plan.result).toEqual([1, 2, 3, 9]);
    expect(isEmptyPlan(plan)).toBe(true);
  });

  test("secondary re-added after the base beats the primary's removal", () => {
    const plan = run(side(1, 3), side(1, 3, [2, NEW]));
    expect(plan).toEqual({
      result: [1, 3, 2],
      primary: { add: [2], remove: [] },
      secondary: none,
    });
  });

  test("primary re-added after the base beats the secondary's removal", () => {
    const plan = run(side(1, 3, [2, NEW]), side(1, 3));
    expect(plan).toEqual({
      result: [1, 3, 2],
      primary: none,
      secondary: { add: [2], remove: [] },
    });
  });

  test("removal wins over a row added before the base or with unknown time", () => {
    expect(run(side(1, 3), side(1, 2, 3)).result).toEqual([1, 3]);
    expect(run(side(1, [2, null], 3), side(1, 3)).result).toEqual([1, 3]);
    expect(run(side(1, [2, BASE_AT], 3), side(1, 3)).result).toEqual([1, 3]);
  });

  test("result keeps the primary's current order, then secondary-only adds in its order", () => {
    const plan = run(side(3, 1, 2, 7), side(8, 1, 2, 6, 3));
    expect(plan.result).toEqual([3, 1, 2, 7, 8, 6]);
    expect(plan.primary).toEqual({ add: [8, 6], remove: [] });
    expect(plan.secondary).toEqual({ add: [7], remove: [] });
  });

  test("duplicates count once, first occurrence wins", () => {
    const plan = run(side(2, 1, 2, 3, 1), side(1, 2, 3, 3));
    expect(plan.result).toEqual([2, 1, 3]);
    expect(isEmptyPlan(plan)).toBe(true);
  });

  test("a later duplicate row added after the base counts as a re-add", () => {
    const plan = run(side(1, 3), side(1, 2, 3, [2, NEW]));
    expect(plan.result).toEqual([1, 3, 2]);
    expect(plan.primary.add).toEqual([2]);
  });

  test("removal on one side plus an add on the other", () => {
    const plan = run(side(1, 2, 3, 4), side(2, 3));
    expect(plan).toEqual({
      result: [2, 3, 4],
      primary: { add: [], remove: [1] },
      secondary: { add: [4], remove: [] },
    });
  });
});

describe("mergePlaylists, push", () => {
  test("secondary matches the primary, base ignored", () => {
    const plan = mergePlaylists({
      mode: "push",
      base: [1, 2, 9],
      baseAt: BASE_AT,
      primary: side(3, 1, 3, 4),
      secondary: side(1, 9, [5, NEW], 9),
    });
    expect(plan).toEqual({
      result: [3, 1, 4],
      primary: none,
      secondary: { add: [3, 4], remove: [9, 5] },
    });
  });

  test("an empty primary empties the secondary", () => {
    const plan = mergePlaylists({
      mode: "push",
      base: null,
      baseAt: null,
      primary: [],
      secondary: side(1, 2),
    });
    expect(plan).toEqual({ result: [], primary: none, secondary: { add: [], remove: [1, 2] } });
  });
});

describe("isEmptyPlan", () => {
  test("any op makes a plan non-empty", () => {
    expect(isEmptyPlan({ result: [1], primary: none, secondary: none })).toBe(true);
    expect(isEmptyPlan({ result: [], primary: { add: [], remove: [1] }, secondary: none })).toBe(
      false,
    );
    expect(isEmptyPlan({ result: [1], primary: none, secondary: { add: [1], remove: [] } })).toBe(
      false,
    );
  });
});

/** mulberry32: small deterministic PRNG. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInput(rand: () => number): MergeInput {
  const pool = 1 + Math.floor(rand() * 10);
  const pick = (): number => 1 + Math.floor(rand() * pool);
  const list = (): number[] => Array.from({ length: Math.floor(rand() * 12) }, pick);
  const hasBase = rand() < 0.8;
  const at = (): number | null => {
    const r = rand();
    if (r < 0.15) return null;
    return BASE_AT + Math.floor((rand() - 0.5) * 4000);
  };
  const rows = (): SideItem[] => list().map((trackId) => ({ trackId, addedAt: at() }));
  return {
    mode: rand() < 0.75 ? "mirror" : "push",
    base: hasBase ? [...new Set(list())] : null,
    baseAt: hasBase ? BASE_AT : null,
    primary: rows(),
    secondary: rows(),
  };
}

describe("mergePlaylists properties", () => {
  test("converges, is idempotent, never duplicates or invents items", () => {
    const rand = prng(0x5eed);
    for (let i = 0; i < 3000; i++) {
      const input = randomInput(rand);
      const plan = mergePlaylists(input);
      const label = JSON.stringify(input);

      expect(new Set(plan.result).size, label).toBe(plan.result.length);
      const seen = new Set([...ids(input.primary), ...ids(input.secondary)]);
      for (const id of plan.result) expect(seen.has(id), label).toBe(true);
      if (input.mode === "push") {
        expect(plan.primary, label).toEqual(none);
        expect(new Set(plan.result), label).toEqual(ids(input.primary));
      }
      for (const ops of [plan.primary, plan.secondary]) {
        expect(new Set(ops.add).size, label).toBe(ops.add.length);
        expect(new Set(ops.remove).size, label).toBe(ops.remove.length);
      }

      const later = BASE_AT + 10_000;
      const primary = apply(input.primary, plan.primary, later);
      const secondary = apply(input.secondary, plan.secondary, later);
      const want = new Set(plan.result);
      expect(ids(primary), label).toEqual(want);
      expect(ids(secondary), label).toEqual(want);

      const again = mergePlaylists({
        mode: input.mode,
        base: plan.result,
        baseAt: later + 1,
        primary,
        secondary,
      });
      expect(isEmptyPlan(again), label).toBe(true);
      expect(new Set(again.result), label).toEqual(want);
    }
  });
});
