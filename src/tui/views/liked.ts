import type { TrackItemView } from "../../ipc/protocol.ts";
import { PagedList } from "../store/paged.ts";
import type { Store } from "../store/index.ts";
import { trackRow } from "./tracks.ts";
import type { Row, ViewDef } from "./types.ts";

/**
 * Liked songs (DemoSpec §3.3): the liked union across services, newest first, fetched in windows of 200 as the cursor
 * moves. Enter plays the whole liked list from the row (`player.play { target: { liked: true } }`), so unloaded pages
 * still play.
 */

const pages = (s: Store): PagedList<TrackItemView> =>
  s.paged<TrackItemView>(
    "liked",
    (offset, limit) => s.request("library.tracks", { view: "liked", offset, limit }),
    ["library"],
  );

export const likedView: ViewDef = {
  id: "liked",
  kind: "tracks",
  title: () => "Liked songs",
  crumb: () => ["Library", "Liked songs"],
  rows({ store }) {
    const p = pages(store);
    if (p.total === null) return [];
    const rows: Row[] = [];
    for (let i = 0; i < p.total; i++) {
      const it = p.get(i);
      rows.push(it ? trackRow(it.track, i + 1) : { type: "loading", id: `@${i}`, index: i });
    }
    return rows;
  },
  foot({ store }) {
    const n = pages(store).total ?? store.d.likedTotal ?? 0;
    return `${n} tracks · merged from Spotify + YT Music`;
  },
  empty: ({ store }) => (pages(store).total === null ? "Loading…" : "No liked songs yet"),
  enter({ store }) {
    pages(store).ensure(0, PagedList.PAGE);
  },
  visible({ store }, from, to) {
    pages(store).ensure(from, to);
  },
  context: () => ({ target: { liked: true } }),
};
