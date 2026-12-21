import { tracks } from "../text.ts";
import type { ArtistView, TrackItemView } from "../../ipc/protocol.ts";
import type { Store } from "../store/index.ts";
import type { PagedList } from "../store/paged.ts";
import { ensureFirst, pagedRows, pagedTrackRows } from "./lists.ts";
import type { ViewDef } from "./types.ts";

/**
 * Artists and one artist (DemoSpec §3.3): `library.artists` as `◎ name  N tracks` rows, and an artist's tracks
 * (`library.tracks {view: "artist"}`, by album then track) that play in the artist's context.
 */

const artistsList = (s: Store): PagedList<ArtistView> =>
  s.paged<ArtistView>(
    "artists",
    (offset, limit) => s.request("library.artists", { offset, limit }),
    ["library"],
  );

const artistTracks = (s: Store, id: number): PagedList<TrackItemView> =>
  s.paged<TrackItemView>(
    `artist:${id}`,
    (offset, limit) => s.request("library.tracks", { view: "artist", id, offset, limit }),
    ["library"],
  );

/** The artist's name: the Artists list's entry, else its first track's first artist. */
function artistName(s: Store, id: number): string {
  const a = artistsList(s)
    .loaded()
    .find((x) => x.id === id);
  return a?.name ?? artistTracks(s, id).get(0)?.track.artists[0] ?? "Artist";
}

export const artistsView: ViewDef = {
  id: "artists",
  kind: "list",
  title: () => "Artists",
  crumb: () => ["Library", "Artists"],
  rows: ({ store }) =>
    pagedRows(artistsList(store), (a) => ({
      type: "item",
      id: `r${a.id}`,
      match: a.name,
      data: a,
      segs: [
        { text: `${store.glyphs.artists} `, fg: "accent2" },
        { text: a.name, bold: true, w: 30 },
        { text: tracks(a.trackCount), fg: "text_dim", at: 33 },
      ],
    })),
  foot: ({ store }) => `${artistsList(store).total ?? 0} artists`,
  empty: ({ store }) => (artistsList(store).total === null ? "Loading…" : "No artists yet"),
  enter: ({ store }) => ensureFirst(artistsList(store)),
  visible: ({ store }, from, to) => artistsList(store).ensure(from, to),
  open(row, { store }) {
    if (row.type !== "item") return false;
    const a = row.data as ArtistView;
    store.goView({ id: "artist", arg: String(a.id) });
    return true;
  },
};

export const artistView: ViewDef = {
  id: "artist",
  kind: "tracks",
  title: ({ store, ref }) => artistName(store, Number(ref.arg)),
  crumb: ({ store, ref }) => ["Artists", artistName(store, Number(ref.arg))],
  rows: ({ store, ref }) => pagedTrackRows(artistTracks(store, Number(ref.arg))),
  foot: ({ store, ref }) => tracks(artistTracks(store, Number(ref.arg)).total ?? 0),
  empty: ({ store, ref }) =>
    artistTracks(store, Number(ref.arg)).total === null ? "Loading…" : "No tracks by this artist",
  enter: ({ store, ref }) => ensureFirst(artistTracks(store, Number(ref.arg))),
  visible: ({ store, ref }, from, to) => artistTracks(store, Number(ref.arg)).ensure(from, to),
  context: ({ ref }) => ({ target: { kind: "artist", id: Number(ref.arg) } }),
};
