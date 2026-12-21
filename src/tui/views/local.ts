import type { TrackItemView } from "../../ipc/protocol.ts";
import type { Store } from "../store/index.ts";
import type { PagedList } from "../store/paged.ts";
import { ensureFirst, pagedTrackRows } from "./lists.ts";
import type { ViewDef } from "./types.ts";

/**
 * Local files (DemoSpec §3.3): tracks with a file in the library (`library.tracks {view: "local"}`), by artist, album
 * and track. Enter plays the loaded files from the row (there is no server-side target for this list).
 */

const localFiles = (s: Store): PagedList<TrackItemView> =>
  s.paged<TrackItemView>(
    "local",
    (offset, limit) => s.request("library.tracks", { view: "local", offset, limit }),
    ["library"],
  );

export const localView: ViewDef = {
  id: "local",
  kind: "tracks",
  title: () => "Local files",
  crumb: () => ["Library", "Local files"],
  rows: ({ store }) => pagedTrackRows(localFiles(store)),
  foot: ({ store }) => `${localFiles(store).total ?? 0} files in ${store.config.library.root}`,
  empty: ({ store }) =>
    localFiles(store).total === null
      ? "Loading…"
      : `No music files in ${store.config.library.root} yet`,
  enter: ({ store }) => ensureFirst(localFiles(store)),
  visible: ({ store }, from, to) => localFiles(store).ensure(from, to),
};
