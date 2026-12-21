import type { Store } from "../store/index.ts";
import type { ViewDef, ViewId, ViewRef } from "./types.ts";

/**
 * Placeholder views so navigation works everywhere while the real ones are built: title, breadcrumb and a
 * "coming soon" empty state. Each is replaced by its own file in views/ (see src/tui/README.md).
 */

function stub(
  id: ViewId,
  title: (s: Store, ref: ViewRef) => string,
  crumb: (s: Store, ref: ViewRef) => string[],
  extra: Partial<ViewDef> = {},
): ViewDef {
  return {
    id,
    kind: "list",
    title: ({ store, ref }) => title(store, ref),
    crumb: ({ store, ref }) => crumb(store, ref),
    rows: () => [],
    empty: ({ store, ref }) => `${title(store, ref)} is coming soon`,
    ...extra,
  };
}

const fixed = (t: string) => () => t;

/** Name of `playlist:<id>` or `playlist:g<id>` from the store's playlists and groups. */
export function playlistName(s: Store, arg: string): string {
  if (arg.startsWith("g"))
    return s.d.groups.find((g) => String(g.id) === arg.slice(1))?.name ?? "Playlist";
  return s.d.playlists.find((p) => String(p.id) === arg)?.name ?? "Playlist";
}

export const STUB_VIEWS: Record<Exclude<ViewId, "liked" | "queue">, ViewDef> = {
  search: stub("search", fixed("Search"), (_s, r) =>
    r.arg ? ["Search", `“${r.arg}”`] : ["Search"],
  ),
  albums: stub("albums", fixed("Albums"), () => ["Library", "Albums"]),
  album: stub("album", fixed("Album"), () => ["Albums"]),
  artists: stub("artists", fixed("Artists"), () => ["Library", "Artists"]),
  artist: stub("artist", fixed("Artist"), () => ["Artists"]),
  local: stub("local", fixed("Local files"), () => ["Library", "Local files"]),
  playlists: stub("playlists", fixed("Playlists"), () => ["Playlists"]),
  playlist: stub(
    "playlist",
    (s, r) => playlistName(s, r.arg),
    (s, r) => ["Playlists", playlistName(s, r.arg)],
  ),
  downloads: stub("downloads", fixed("Downloads"), () => ["Downloads"]),
  sync: stub("sync", fixed("Sync review"), () => ["Sync review"]),
  accounts: stub("accounts", fixed("Accounts"), () => ["Accounts"]),
  settings: stub("settings", fixed("Settings"), () => ["Settings"]),
  lyrics: stub("lyrics", fixed("Lyrics"), () => ["Lyrics"], { filterable: false }),
};
