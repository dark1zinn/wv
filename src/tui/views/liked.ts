import type { TrackItemView } from "../../ipc/protocol.ts";
import { PagedList } from "../store/paged.ts";
import type { Store } from "../store/index.ts";
import { loadingRow } from "./lists.ts";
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

/** A liked track's row (module-level: the paged list converts each window once). */
const likedRow = (it: TrackItemView, i: number): Row => trackRow(it.track, i + 1);

export const likedView: ViewDef = {
  id: "liked",
  kind: "tracks",
  title: () => "Liked songs",
  crumb: () => ["Library", "Liked songs"],
  rows({ store }) {
    const p = pages(store);
    return p.total === null ? [] : p.rows(likedRow, loadingRow);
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
