import { openFixMatchForTarget } from "../components/fixmatch.ts";
import type { ActionId } from "../keymap/index.ts";
import type { Store } from "../store/index.ts";
import { accountsView } from "./accounts.ts";
import { albumsView, albumView } from "./albums.ts";
import { artistsView, artistView } from "./artists.ts";
import { downloadsView } from "./downloads.ts";
import { likedView } from "./liked.ts";
import { localView } from "./local.ts";
import { lyricsView } from "./lyrics.ts";
import { playlistsView, playlistView } from "./playlists.ts";
import { queueView } from "./queue.ts";
import { searchView } from "./search.ts";
import { settingsView } from "./settings.ts";
import { syncView } from "./sync.ts";
import type { Command, ViewDef, ViewId } from "./types.ts";

/**
 * Every main-pane view by id (src/tui/README.md "Adding a view"). A view file exports its ViewDef; list it here.
 * Built on first use: the views import the store, which imports this module, so a module-level object would read
 * view bindings before they exist whenever a view module is imported first.
 */
const VIEWS = (): Record<ViewId, ViewDef> => ({
  search: searchView,
  liked: likedView,
  albums: albumsView,
  album: albumView,
  artists: artistsView,
  artist: artistView,
  local: localView,
  playlists: playlistsView,
  playlist: playlistView,
  lyrics: lyricsView,
  queue: queueView,
  downloads: downloadsView,
  sync: syncView,
  accounts: accountsView,
  settings: settingsView,
});

let views: Record<ViewId, ViewDef> | undefined;

export function viewDef(id: string): ViewDef | undefined {
  views ??= VIEWS();
  return Object.hasOwn(views, id) ? views[id as ViewId] : undefined;
}

/**
 * Actions handled the same way from every view and pane (after the current view's `onAction`, before the shell's
 * default): the fix-match dialog, for example. Return true when handled.
 */
export const ACTION_HOOKS: Partial<Record<ActionId, (count: number, store: Store) => boolean>> = {
  fixMatch: (_n, s) => {
    openFixMatchForTarget(s);
    return true;
  },
};

/** Extra palette commands, listed after the shell's (they may read the store when run). */
export const COMMANDS: Command[] = [];
