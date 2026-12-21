import { ratio, tokenSetRatio } from "./fuzzy.ts";
import { normalize, normArtist, normTitle } from "./normalize.ts";

/** Relevance of a typed search query to tracks, albums and artists (0..1), shared by local and provider search. */

export interface Query {
  /** Normalized query text. */
  q: string;
  tokens: string[];
}

/** null for a query with no searchable characters. */
export function parseQuery(query: string): Query | null {
  const q = normalize(query);
  return q === "" ? null : { q, tokens: q.split(" ") };
}

/**
 * Similarity of a normalized query to a normalized candidate. Token-set ratio makes word order irrelevant; the plain
 * ratio and the share of candidate words the query covers separate "Hello" from "Hello (Remix)" (both score 1 on
 * token sets); prefix coverage of the query rewards search-as-you-type input ("boh rhap").
 */
function matchScore(query: Query, cand: string): number {
  if (cand === "") return 0;
  const { q, tokens } = query;
  const candTokens = cand.split(" ");
  let qCovered = 0;
  for (const t of tokens) if (candTokens.some((c) => c.startsWith(t))) qCovered++;
  let candCovered = 0;
  for (const c of candTokens) if (tokens.some((t) => c.startsWith(t))) candCovered++;
  return (
    0.35 * tokenSetRatio(q, cand) +
    0.25 * ratio(q, cand) +
    0.2 * (qCovered / tokens.length) +
    0.2 * (candCovered / candTokens.length)
  );
}

function bestScore(query: Query, cands: string[]): number {
  let best = 0;
  for (const c of cands) best = Math.max(best, matchScore(query, c));
  return best;
}

/** "title", "artist title" for each artist, all artists + title, and the same with the unstripped title. */
export function trackScore(query: Query, title: string, artists: string[]): number {
  const t = normTitle(title);
  const full = normalize(title);
  const names = artists.map(normArtist);
  const cands = [t, ...names.map((a) => `${a} ${t}`)];
  if (names.length > 1) cands.push(`${names.join(" ")} ${t}`);
  if (full !== t) cands.push(full, ...names.map((a) => `${a} ${full}`));
  return bestScore(query, cands);
}

export function albumScore(query: Query, title: string, artist: string | null): number {
  const t = normalize(title);
  const cands = [t];
  if (artist) {
    const a = normArtist(artist);
    cands.push(`${a} ${t}`, `${t} ${a}`);
  }
  return bestScore(query, cands);
}

export function artistScore(query: Query, name: string): number {
  return bestScore(query, [normArtist(name)]);
}
