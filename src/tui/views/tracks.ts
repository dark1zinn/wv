import type { TrackInfo } from "../../ipc/protocol.ts";
import { artistsOf } from "../store/index.ts";
import type { Row, TrackRow } from "./types.ts";

/**
 * Generic track-list rows (DemoSpec §3.2). Album, artist, playlist, local and search views build their rows with
 * these; the shell draws them with the standard columns (components/list.ts).
 */

/** Filter text of a track: title, artists and album (DemoSpec §7.7). */
export const trackMatch = (t: TrackInfo): string => `${t.title} ${artistsOf(t)} ${t.album ?? ""}`;

/** A track row numbered `n` (1-based position shown in the `#` column). */
export function trackRow(
  t: TrackInfo,
  n: number | string,
  extra: Partial<TrackRow> = {},
): TrackRow {
  return {
    type: "track",
    id: String(t.id),
    track: t,
    num: String(n),
    match: trackMatch(t),
    ...extra,
  };
}

/** Rows of a plain track list, numbered from 1. Duplicate tracks get distinct row ids. */
export function trackRows(tracks: readonly TrackInfo[]): Row[] {
  const seen = new Set<number>();
  return tracks.map((t, i) => {
    const dup = seen.has(t.id);
    seen.add(t.id);
    return trackRow(t, i + 1, dup ? { id: `${t.id}@${i}` } : {});
  });
}

/** Low match confidence (⚠): a guessed YouTube Music link below 0.72 (DemoSpec §3.2). */
export const LOW_CONFIDENCE = 0.72;

export const isLowConfidence = (t: TrackInfo): boolean =>
  !t.local && t.confidence !== null && t.confidence < LOW_CONFIDENCE;
