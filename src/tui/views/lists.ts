import type { TrackInfo } from "../../ipc/protocol.ts";
import { PagedList } from "../store/paged.ts";
import { fmtLong, tracks } from "../text.ts";
import { trackRow } from "./tracks.ts";
import type { Row } from "./types.ts";

/** Shared by the paged library views (albums, artists, local files, playlists): rows and foot text of a PagedList. */

/** The row of a window still in flight. */
export const loadingRow = (i: number): Row => ({ type: "loading", id: `@${i}`, index: i });

/** One row per item: loaded items through `row`, `loading` placeholders for windows still in flight. */
export function pagedRows<T>(p: PagedList<T>, row: (it: T, i: number) => Row): Row[] {
  if (p.total === null) return [];
  return p.rows(row, loadingRow);
}

/** A track row numbered from 1 (a track may repeat in a playlist, so row ids carry the position). */
const positionedTrackRow = (it: { track: TrackInfo }, i: number): Row =>
  trackRow(it.track, i + 1, { id: `${it.track.id}@${i}` });

/** Track rows of a paged list; one module-level builder, so the list converts each window once. */
export function pagedTrackRows<T extends { track: TrackInfo }>(p: PagedList<T>): Row[] {
  return pagedRows(p, positionedTrackRow);
}

/** `{n} tracks · {length}`; the length only once every window is in (a partial sum would be wrong). */
export function tracksFoot<T extends { track: TrackInfo }>(p: PagedList<T>): string {
  const n = p.total ?? 0;
  const items = p.loaded();
  if (n === 0 || items.length < n) return tracks(n);
  return `${tracks(n)} · ${fmtLong(items.reduce((ms, it) => ms + it.track.durationMs, 0))}`;
}

/** Load the first window when a view opens. */
export const ensureFirst = <T>(p: PagedList<T>): void => p.ensure(0, PagedList.PAGE);
