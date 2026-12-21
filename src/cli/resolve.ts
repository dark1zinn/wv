import type { RpcClient } from "../ipc/client.ts";
import type { SearchHitView } from "../ipc/protocol.ts";
import type { HitKind } from "../ipc/schema.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit } from "./exit.ts";
import { pick } from "./picker.ts";

/** Fuzzy query → one library item (PLAN §16 "Query resolution"). */

/** Two hits closer than this are ambiguous. */
export const AMBIGUITY_GAP = 0.08;

export function hitDetail(h: SearchHitView): string {
  if (h.kind !== "track" || !h.track) return h.kind;
  const t = h.track;
  return [t.artists.join(", "), t.album].filter(Boolean).join(" · ");
}

export function isAmbiguous(hits: SearchHitView[]): boolean {
  return hits.length > 1 && hits[0]!.score - hits[1]!.score < AMBIGUITY_GAP;
}

export async function resolveQuery(
  ctx: CliContext,
  client: RpcClient,
  query: string,
  kinds?: HitKind[],
): Promise<SearchHitView> {
  const { hits } = await client.call("library.search", {
    q: query,
    ...(kinds ? { types: kinds } : {}),
    limit: 20,
  });
  const first = hits[0];
  if (!first) throw new CliError(`nothing in the library matches "${query}"`, Exit.notFound);
  if (!isAmbiguous(hits)) return first;

  const interactive = !ctx.globals.json && process.stdin.isTTY && process.stderr.isTTY;
  if (!interactive) {
    throw new CliError(`"${query}" is ambiguous; be more specific`, Exit.ambiguous, {
      choices: hits.slice(0, 10).map((h) => ({
        kind: h.kind,
        id: h.id,
        label: h.label,
        detail: hitDetail(h),
        score: h.score,
      })),
    });
  }
  const chosen = await pick(
    `Several matches for "${query}":`,
    hits.map((h) => ({
      label: `${h.kind === "track" ? "" : `[${h.kind}] `}${h.label}`,
      detail: hitDetail(h),
      value: h,
    })),
  );
  if (!chosen) throw new CliError("canceled", Exit.error);
  return chosen;
}
