import type { TrackInfo } from "../../ipc/protocol.ts";
import { PagedList } from "../store/paged.ts";
import { fmtLong, tracks } from "../text.ts";
import { trackRow } from "./tracks.ts";
import type { Row } from "./types.ts";

/** Shared by the paged library views (albums, artists, local files, playlists): rows and foot text of a PagedList. */

/** One row per item: loaded items through `row`, `loading` placeholders for windows still in flight. */
export function pagedRows<T>(p: PagedList<T>, row: (it: T, i: number) => Row): Row[] {
  if (p.total === null) return [];
  const rows: Row[] = [];
  for (let i = 0; i < p.total; i++) {
    const it = p.get(i);
    rows.push(it === undefined ? { type: "loading", id: `@${i}`, index: i } : row(it, i));
  }
  return rows;
}

/** Track rows numbered from 1 (a track may repeat in a playlist, so row ids carry the position). */
export function pagedTrackRows<T extends { track: TrackInfo }>(p: PagedList<T>): Row[] {
  return pagedRows(p, (it, i) => trackRow(it.track, i + 1, { id: `${it.track.id}@${i}` }));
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
