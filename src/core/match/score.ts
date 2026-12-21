/** Track matching score (PLAN §10): how likely a provider track is the same recording as a canonical target. */

import type { ProviderTrack } from "../../providers/types.ts";
import { jaroWinkler, tokenSetRatio } from "../text/fuzzy.ts";
import { normalize, normArtist, normTitle, splitArtists } from "../text/normalize.ts";

export interface MatchTarget {
  title: string;
  artists: string[];
  album?: string | null;
  durationMs: number;
  isrc?: string | null;
}

/** Every term of the score, so a UI can explain a match. */
export interface MatchFeatures {
  /** Token set ratio of the normalized titles, 0..1. */
  title: number;
  /** Best artist similarity (0.85 weight) plus 0.15 when every target artist is credited, 0..1. */
  artist: number;
  /** Every target artist matched a candidate artist (or the candidate title's credits). */
  allArtists: boolean;
  /** 1 within 2 s, linear to 0 at 10 s, 0 up to 15 s. */
  duration: number;
  /** Candidate minus target duration. */
  durationDeltaMs: number;
  /** Additive: +0.08 song, +0.04 video from the artist's own channel, −0.02 other video. */
  type: number;
  /** Additive: −0.25 per variant mismatch, at least −0.5. */
  penalty: number;
  /** Variant markers (live, remix, …) present in only one of the titles. */
  variants: string[];
}

export interface ScoredCandidate {
  candidate: ProviderTrack;
  score: number;
  features: MatchFeatures;
}

export const THRESHOLDS = { play: 0.72, flag: 0.55, merge: 0.85 } as const;

export const WEIGHTS = { title: 0.45, artist: 0.25, duration: 0.22 } as const;

const REJECT_DELTA_MS = 15_000;
const FULL_DELTA_MS = 2_000;
const ZERO_DELTA_MS = 10_000;
/** jaroWinkler at or above this counts an artist as credited. */
const ARTIST_MATCH = 0.9;
const ARTIST_BEST_WEIGHT = 0.85;
const ARTIST_ALL_BONUS = 0.15;
const TYPE_SONG = 0.08;
const TYPE_OFFICIAL_VIDEO = 0.04;
const TYPE_OTHER_VIDEO = -0.02;
const VARIANT_PENALTY = -0.25;
const MAX_PENALTY = -0.5;

/** Version markers, matched on normalized titles. */
const VARIANTS: Record<string, RegExp> = Object.fromEntries(
  Object.entries({
    live: "live|en vivo|ao vivo|en directo|en concierto",
    remix: "remix(?:ed)?|rmx|(?:club|extended|vip|dub) mix|bootleg|mashup",
    cover: "cover(?:ed)?|tribute",
    acoustic: "acoustic|unplugged",
    instrumental: "instrumental|inst|off vocal|backing track",
    karaoke: "karaoke|カラオケ|노래방|in the style of",
    "sped up": "(?:sped|speed) up|spedup",
    slowed: "slowed|reverb",
    nightcore: "nightcore",
    "8d": "8d",
    // Beyond PLAN §10's list (golden set: platform sessions and re-recordings otherwise tie with the studio original).
    session: "sessions?|recorded (?:at|in|for|live)|gravado",
    "re-recording": "taylors version|re ?record(?:ed|ing)?",
    demo: "demo",
  }).map(([name, words]) => [
    name,
    // `\b` is ASCII-only; titles may be any script.
    new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, "gu"),
  ]),
);

function countMatches(re: RegExp, s: string): number {
  re.lastIndex = 0;
  let n = 0;
  while (re.exec(s) !== null) n++;
  return n;
}

/** The title before its first bracket or " - " qualifier: "Live Forever" in "Live Forever (Live)". */
const BASE_END_RE = /\s*(?:[([]|\s[-–—]\s).*$/u;

/**
 * Variant markers present in one title but not the other. A marker that is part of a base title ("Live Forever")
 * counts occurrences instead, so "Live Forever" vs "Live Forever (Live)" still differs; elsewhere repeats don't
 * matter ("(Live) [Live; Acoustic]").
 */
export function variantMismatches(a: string, b: string): string[] {
  const na = normalize(a);
  const nb = normalize(b);
  const baseA = normalize(a.replace(BASE_END_RE, ""));
  const baseB = normalize(b.replace(BASE_END_RE, ""));
  const out: string[] = [];
  for (const [name, re] of Object.entries(VARIANTS)) {
    const ca = countMatches(re, na);
    const cb = countMatches(re, nb);
    const inBase = countMatches(re, baseA) > 0 || countMatches(re, baseB) > 0;
    if (inBase ? ca !== cb : ca > 0 !== cb > 0) out.push(name);
  }
  return out;
}

export function durationScore(deltaMs: number): number | null {
  const d = Math.abs(deltaMs);
  if (d > REJECT_DELTA_MS) return null;
  if (d <= FULL_DELTA_MS) return 1;
  if (d <= ZERO_DELTA_MS) return 1 - (d - FULL_DELTA_MS) / (ZERO_DELTA_MS - FULL_DELTA_MS);
  return 0;
}

/** Channel decorations that are not part of the artist's name. */
const CHANNEL_SUFFIX_RE = /(?:\s*-\s*topic|\s*vevo|\s+official(?:\s+channel)?|\s*official)$/iu;
const LEADING_THE_RE = /^the /u;

/** Comparable artist key: normalized, no leading "the", no channel suffix. */
function artistKey(name: string): string {
  return normArtist(name.replace(CHANNEL_SUFFIX_RE, "")).replace(LEADING_THE_RE, "");
}

/** Compact form for channel-name comparison ("TheKillersVEVO" ↔ "The Killers"); both sides get the same folding. */
function compact(key: string): string {
  return key.replace(/ /gu, "").replace(/^the/u, "");
}

const TITLE_FEAT_RE =
  /[([]\s*(?:feat\.?|ft\.?|featuring|with)\s([^)\]]*)[)\]]|\s(?:feat\.|ft\.|featuring)\s(.*)$/iu;

/** Artists credited in a title ("Song (feat. X & Y)"). */
function titleCredits(title: string): string[] {
  const m = TITLE_FEAT_RE.exec(title.normalize("NFKC"));
  const credit = m?.[1] ?? m?.[2];
  return credit === undefined ? [] : splitArtists(credit);
}

/** "Artist - Title …" or "Artist: Title …", the usual shape of video titles. */
const VIDEO_ARTIST_RE = /^([^-–—:|]+?)\s*(?:\s[-–—]\s|:\s)/u;

/** Artists named at the start of a video title; uploads by labels and fans often credit them only there. */
function videoTitleArtists(title: string): string[] {
  const m = VIDEO_ARTIST_RE.exec(title.normalize("NFKC"));
  return m?.[1] === undefined ? [] : splitArtists(m[1]);
}

function bestSimilarity(key: string, others: readonly string[]): number {
  let best = 0;
  for (const o of others) {
    const s = key === o || compact(key) === compact(o) ? 1 : jaroWinkler(key, o);
    if (s > best) best = s;
    if (best === 1) break;
  }
  return best;
}

function scoreArtists(
  target: readonly string[],
  cand: readonly string[],
): { artist: number; allArtists: boolean } {
  if (target.length === 0 || cand.length === 0) return { artist: 0, allArtists: false };
  let best = 0;
  let all = true;
  for (const t of target) {
    const s = bestSimilarity(t, cand);
    if (s > best) best = s;
    if (s < ARTIST_MATCH) all = false;
  }
  return { artist: ARTIST_BEST_WEIGHT * best + (all ? ARTIST_ALL_BONUS : 0), allArtists: all };
}

/** A video uploaded by the artist's own channel ("Adele", "AdeleVEVO", "Adele Official"). */
function isOfficialChannel(
  channels: ProviderTrack["artists"],
  targetKeys: readonly string[],
): boolean {
  const wanted = new Set(targetKeys.map(compact));
  return channels.some((c) => wanted.has(compact(artistKey(c.name))));
}

/** null = rejected (|Δduration| > 15 s). */
export function scoreCandidate(
  target: MatchTarget,
  cand: ProviderTrack,
): { score: number; features: MatchFeatures } | null {
  const durationDeltaMs = cand.durationMs - target.durationMs;
  const duration = durationScore(durationDeltaMs);
  if (duration === null) return null;

  const tTitle = normTitle(target.title);
  const cTitle = normTitle(cand.title);
  const title = tokenSetRatio(tTitle, cTitle);

  const targetKeys = [...target.artists.flatMap(splitArtists), ...titleCredits(target.title)].map(
    artistKey,
  );
  const candKeys = [
    ...cand.artists.flatMap((a) => splitArtists(a.name)),
    ...titleCredits(cand.title),
    ...(cand.kind === "song" ? [] : videoTitleArtists(cand.title)),
  ].map(artistKey);
  const { artist, allArtists } = scoreArtists(targetKeys.filter(Boolean), candKeys.filter(Boolean));

  const type =
    cand.kind === "song"
      ? TYPE_SONG
      : isOfficialChannel(cand.artists, targetKeys)
        ? TYPE_OFFICIAL_VIDEO
        : TYPE_OTHER_VIDEO;

  const variants = variantMismatches(target.title, cand.title);
  const penalty =
    variants.length === 0 ? 0 : Math.max(MAX_PENALTY, variants.length * VARIANT_PENALTY);

  const raw =
    WEIGHTS.title * title + WEIGHTS.artist * artist + WEIGHTS.duration * duration + type + penalty;
  const score = Math.min(1, Math.max(0, raw));
  return {
    score,
    features: { title, artist, allArtists, duration, durationDeltaMs, type, penalty, variants },
  };
}

/** Rejected candidates dropped; best first; ties keep input order. */
export function rankCandidates(target: MatchTarget, cands: ProviderTrack[]): ScoredCandidate[] {
  const out: ScoredCandidate[] = [];
  for (const candidate of cands) {
    const r = scoreCandidate(target, candidate);
    if (r !== null) out.push({ candidate, score: r.score, features: r.features });
  }
  // Array.prototype.sort is stable.
  return out.sort((a, b) => b.score - a.score);
}
