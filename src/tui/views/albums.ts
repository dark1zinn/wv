import { tracks } from "../text.ts";
import type { AlbumView, TrackItemView } from "../../ipc/protocol.ts";
import { hslHex } from "../../core/color.ts";
import { HUES } from "../components/right.ts";
import type { Color } from "../components/canvas.ts";
import { luminance } from "../theme/themes.ts";
import type { Store } from "../store/index.ts";
import type { PagedList } from "../store/paged.ts";
import { ensureFirst, pagedRows, pagedTrackRows, tracksFoot } from "./lists.ts";
import type { ViewDef } from "./types.ts";

/**
 * Albums and one album (DemoSpec §3.3): `library.albums` as `▣ title  artist · year · N tracks` rows, and an album's
 * tracks (`library.tracks {view: "album"}`) that play in the album's context.
 */

export const albumsList = (s: Store): PagedList<AlbumView> =>
  s.paged<AlbumView>("albums", (offset, limit) => s.request("library.albums", { offset, limit }), [
    "library",
  ]);

const albumTracks = (s: Store, id: number): PagedList<TrackItemView> =>
  s.paged<TrackItemView>(
    `album:${id}`,
    (offset, limit) => s.request("library.tracks", { view: "album", id, offset, limit }),
    ["library"],
  );

/** Album glyph colour: a stable hue from the album id (the demo's palette); mono themes use the text colour. */
export function albumGlyphColor(s: Store, id: number): Color {
  if (s.theme.mono) return "text";
  // The demo's hues, lighter on dark backgrounds so the mark keeps 3:1 (PLAN §17.5).
  const l = luminance(s.theme.bg) > 0.4 ? 0.38 : 0.62;
  return hslHex(HUES[(id - 1 + HUES.length) % HUES.length]!, 0.55, l);
}

/** What the album view knows about album `id`: the Albums list's entry, else its first track's tags. */
function albumInfo(
  s: Store,
  id: number,
): { title: string; artist: string; year: number | null } | null {
  const a = albumsList(s)
    .loaded()
    .find((x) => x.id === id);
  if (a) return { title: a.title, artist: a.artist ?? "", year: a.year };
  const t = albumTracks(s, id).get(0)?.track;
  return t ? { title: t.album ?? "", artist: t.artists[0] ?? "", year: t.year } : null;
}

export const albumsView: ViewDef = {
  id: "albums",
  kind: "list",
  title: () => "Albums",
  crumb: () => ["Library", "Albums"],
  rows({ store }) {
    const w = store.geo().iw;
    return pagedRows(albumsList(store), (a) => {
      const meta = [a.artist, a.year, tracks(a.trackCount)].filter((x) => x !== null && x !== "");
      return {
        type: "item",
        id: `a${a.id}`,
        match: `${a.title} ${a.artist ?? ""}`,
        data: a,
        segs: [
          { text: `${store.glyphs.albums} `, fg: albumGlyphColor(store, a.id) },
          { text: a.title, bold: true, w: Math.floor(w * 0.45) },
          { text: meta.join(" · "), fg: "text_dim" },
        ],
      };
    });
  },
  foot: ({ store }) => `${albumsList(store).total ?? 0} albums`,
  empty: ({ store }) => (albumsList(store).total === null ? "Loading…" : "No albums yet"),
  enter: ({ store }) => ensureFirst(albumsList(store)),
  visible: ({ store }, from, to) => albumsList(store).ensure(from, to),
  open(row, { store }) {
    if (row.type !== "item") return false;
    const a = row.data as AlbumView;
    store.goView({ id: "album", arg: String(a.id) });
    return true;
  },
};

export const albumView: ViewDef = {
  id: "album",
  kind: "tracks",
  title({ store, ref }) {
    const a = albumInfo(store, Number(ref.arg));
    if (!a) return "Album";
    return `${a.title} — ${a.artist}${a.year ? ` (${a.year})` : ""}`;
  },
  crumb: ({ store, ref }) => ["Albums", albumInfo(store, Number(ref.arg))?.title ?? "Album"],
  rows: ({ store, ref }) => pagedTrackRows(albumTracks(store, Number(ref.arg))),
  foot: ({ store, ref }) => tracksFoot(albumTracks(store, Number(ref.arg))),
  empty: ({ store, ref }) =>
    albumTracks(store, Number(ref.arg)).total === null ? "Loading…" : "No tracks on this album",
  enter: ({ store, ref }) => ensureFirst(albumTracks(store, Number(ref.arg))),
  visible: ({ store, ref }, from, to) => albumTracks(store, Number(ref.arg)).ensure(from, to),
  context: ({ ref }) => ({ target: { kind: "album", id: Number(ref.arg) } }),
};
