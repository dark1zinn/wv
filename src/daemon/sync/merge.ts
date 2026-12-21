/**
 * Pure three-way playlist merge (PLAN §7.3). Works on canonical track ids with
 * set semantics: a list holding an id twice counts it once, and its first
 * occurrence decides the order.
 */

/** One row of a side's current list. */
export interface SideItem {
  /** Canonical track id. */
  trackId: number;
  /** When the row was added, epoch ms, or null when unknown. */
  addedAt: number | null;
}

/** `mirror` merges both ways; `push` copies the primary onto the secondary. */
export type MergeMode = "mirror" | "push";

/** Inputs of one merge. */
export interface MergeInput {
  mode: MergeMode;
  /** Canonical ids of the list at the last successful sync, null before the first run. */
  base: number[] | null;
  /** Epoch ms of that sync, null before the first run. */
  baseAt: number | null;
  /** The primary provider's current list (its order wins), and the other side's. */
  primary: SideItem[];
  secondary: SideItem[];
}

/** Writes for one side: `add` in append order; `remove` drops every row of that track. */
export interface SideOps {
  add: number[];
  remove: number[];
}

/** Outcome of a merge. */
export interface MergePlan {
  /** The merged list both sides should hold afterwards (the next base). */
  result: number[];
  primary: SideOps;
  secondary: SideOps;
}

/** Deduped side: ids in first-occurrence order, plus the latest known `addedAt` per id. */
interface Side {
  order: number[];
  addedAt: Map<number, number | null>;
}

function dedupe(items: SideItem[]): Side {
  const order: number[] = [];
  const addedAt = new Map<number, number | null>();
  for (const { trackId, addedAt: at } of items) {
    if (!addedAt.has(trackId)) {
      order.push(trackId);
      addedAt.set(trackId, at);
      continue;
    }
    // Any row added after the base counts as a re-add, so keep the latest.
    const prev = addedAt.get(trackId) ?? null;
    if (at !== null && (prev === null || at > prev)) addedAt.set(trackId, at);
  }
  return { order, addedAt };
}

function opsFor(side: Side, result: number[], inResult: Set<number>): SideOps {
  return {
    add: result.filter((id) => !side.addedAt.has(id)),
    remove: side.order.filter((id) => !inResult.has(id)),
  };
}

/** Whether a side re-added `id` after the base was taken. */
function readded(side: Side, id: number, baseAt: number | null): boolean {
  const at = side.addedAt.get(id) ?? null;
  return at !== null && baseAt !== null && at > baseAt;
}

/** Plans the writes that bring both sides of a linked playlist to the same set. */
export function mergePlaylists(input: MergeInput): MergePlan {
  const a = dedupe(input.primary);
  const b = dedupe(input.secondary);

  if (input.mode === "push") {
    const result = a.order;
    const inResult = new Set(result);
    return { result, primary: { add: [], remove: [] }, secondary: opsFor(b, result, inResult) };
  }

  // No base yet: nothing can have been removed, so every item is kept (union).
  const base = new Set(input.base ?? []);
  const keep = (id: number): boolean => {
    const inA = a.addedAt.has(id);
    const inB = b.addedAt.has(id);
    if (!base.has(id) || (inA && inB)) return true;
    // In the base and gone from at least one side: removal wins unless the
    // side still holding it re-added it after the base.
    if (inA) return readded(a, id, input.baseAt);
    if (inB) return readded(b, id, input.baseAt);
    return false;
  };

  const result = a.order.filter(keep);
  for (const id of b.order) if (!a.addedAt.has(id) && keep(id)) result.push(id);
  const inResult = new Set(result);
  return {
    result,
    primary: opsFor(a, result, inResult),
    secondary: opsFor(b, result, inResult),
  };
}

/** True when a plan writes nothing. */
export function isEmptyPlan(plan: MergePlan): boolean {
  return (
    plan.primary.add.length === 0 &&
    plan.primary.remove.length === 0 &&
    plan.secondary.add.length === 0 &&
    plan.secondary.remove.length === 0
  );
}
