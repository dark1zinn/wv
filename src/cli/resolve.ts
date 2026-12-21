import type { RpcClient } from "../ipc/client.ts";
import type { SearchHitView } from "../ipc/protocol.ts";
import type { HitKind, Params, SearchSource } from "../ipc/schema.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit } from "./exit.ts";
import { pick } from "./picker.ts";

/** Fuzzy query → one library item (PLAN §16 "Query resolution"). */

/** Two hits closer than this are ambiguous. */
export const AMBIGUITY_GAP = 0.08;
/** A clear local hit at least this good plays without asking YouTube Music (fast, works offline). */
export const LOCAL_FIRST_SCORE = 0.8;

export const SOURCE_LABEL: Record<SearchSource, string> = {
  local: "local",
  ytmusic: "YouTube Music",
};

export function hitDetail(h: SearchHitView): string {
  const where = h.source === "ytmusic" ? SOURCE_LABEL.ytmusic : null;
  if (h.kind !== "track" || !h.track) return [h.kind, where].filter(Boolean).join(" · ");
  const t = h.track;
  return [t.artists.join(", "), t.album, where].filter(Boolean).join(" · ");
}

/** What `player.play` / `queue.add` should play for a hit. */
export function hitTarget(h: SearchHitView): NonNullable<Params<"queue.add">["target"]> {
  if (h.id !== undefined) return { kind: h.kind, id: h.id };
  if (h.ref !== undefined) return { ref: h.ref };
  throw new CliError("the daemon returned a search hit without an id", Exit.error);
}

export function parseSource(value: string | undefined): SearchSource | undefined {
  if (value === undefined) return undefined;
  if (value === "local" || value === "ytmusic") return value;
  throw new CliError(`unknown --source ${value}; expected local or ytmusic`, Exit.usage);
}

export function isAmbiguous(hits: SearchHitView[]): boolean {
  return hits.length > 1 && hits[0]!.score - hits[1]!.score < AMBIGUITY_GAP;
}

/**
 * Local catalog first: a clear, strong local hit wins without a network round trip. Otherwise (or with an explicit
 * `source`) the daemon searches the local catalog and YouTube Music together.
 */
export async function resolveQuery(
  ctx: CliContext,
  client: RpcClient,
  query: string,
  kinds?: HitKind[],
  source?: SearchSource,
): Promise<SearchHitView> {
  const search = async (providers: SearchSource[]) =>
    (
      await client.call("library.search", {
        q: query,
        ...(kinds ? { types: kinds } : {}),
        providers,
        limit: 20,
      })
    ).hits;
  let hits: SearchHitView[];
  if (source) {
    hits = await search([source]);
  } else {
    const local = await search(["local"]);
    const best = local[0];
    hits =
      best && best.score >= LOCAL_FIRST_SCORE && !isAmbiguous(local)
        ? local
        : await search(["local", "ytmusic"]);
  }
  const first = hits[0];
  if (!first) throw new CliError(`nothing matches "${query}"`, Exit.notFound);
  if (!isAmbiguous(hits)) return first;

  const interactive = !ctx.globals.json && process.stdin.isTTY && process.stderr.isTTY;
  if (!interactive) {
    throw new CliError(`"${query}" is ambiguous; be more specific`, Exit.ambiguous, {
      choices: hits.slice(0, 10).map((h) => ({
        kind: h.kind,
        source: h.source,
        ...(h.id !== undefined ? { id: h.id } : {}),
        ...(h.ref !== undefined ? { ref: h.ref } : {}),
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
