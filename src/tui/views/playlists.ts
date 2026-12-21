import type { GroupView, PlaylistItemView, PlaylistView } from "../../ipc/protocol.ts";
import type { Color } from "../components/canvas.ts";
import { badgeOf, type Store, sidebarPlaylists } from "../store/index.ts";
import type { PagedList } from "../store/paged.ts";
import { ensureFirst, pagedTrackRows, tracksFoot } from "./lists.ts";
import type { ViewDef, ViewRef } from "./types.ts";

/**
 * Playlists (DemoSpec §3.4): linked groups (`S+Y`) and the account playlists that aren't in one, with their mode and
 * sync state; a playlist or group opens its tracks (`playlists.get {id}` / `{groupId}`, a group being the members'
 * deduped union) and plays them in that context.
 */

type Subject = { group: GroupView } | { playlist: PlaylistView };

/** The group (`g<id>`) or account playlist (`<id>`) a `playlist:` arg names. */
function subject(s: Store, arg: string): Subject | null {
  if (arg.startsWith("g")) {
    const group = s.d.groups.find((g) => String(g.id) === arg.slice(1));
    return group ? { group } : null;
  }
  const playlist = s.d.playlists.find((p) => String(p.id) === arg);
  return playlist ? { playlist } : null;
}

/** Name of `playlist:<id>` or `playlist:g<id>`. */
export function playlistName(s: Store, arg: string): string {
  const x = subject(s, arg);
  return x ? ("group" in x ? x.group.name : x.playlist.name) : "Playlist";
}

/** `just now`, `3 min ago`, `2 h ago`, `5 d ago`. */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

/**
 * The sync column (DemoSpec §3.4): open issues first, then changes a dry run found (only while the group hasn't synced
 * since), else when it last synced (a group's last applied sync, or its members' last pull for `view` groups).
 */
export function syncText(s: Store, x: Subject): { text: string; fg: Color } {
  const g = s.glyphs;
  const members = "group" in x ? x.group.members : [x.playlist];
  const issues = members.reduce((n, m) => n + m.issues, 0);
  if (issues > 0)
    return { text: `${g.warn} ${issues} issue${issues === 1 ? "" : "s"}`, fg: "warn" };
  if ("group" in x) {
    const p = s.syncPending.get(x.group.id);
    if (p && p.changes > 0 && p.baseAt === x.group.baseAt)
      return {
        text: `${g.repeat} ${p.changes} change${p.changes === 1 ? "" : "s"} pending`,
        fg: "accent2",
      };
  }
  const pulls = members.map((m) => m.syncedAt);
  const at =
    "group" in x && x.group.baseAt !== null
      ? x.group.baseAt
      : pulls.includes(null)
        ? null
        : Math.min(...(pulls as number[]));
  if (at === null) return { text: "not synced yet", fg: "text_dim" };
  return { text: `${g.check} synced ${ago(at, s.now())}`, fg: "ok" };
}

export const playlistsView: ViewDef = {
  id: "playlists",
  kind: "list",
  title: () => "Playlists",
  crumb: () => ["Playlists"],
  rows({ store }) {
    const nw = Math.max(12, Math.floor(store.geo().iw * 0.38));
    return sidebarPlaylists(store).flatMap((p) => {
      const x = subject(store, p.ref.arg);
      if (!x) return [];
      const mode = "group" in x ? ` · ${x.group.mode}` : "";
      const n = "group" in x ? x.group.trackCount : (x.playlist.trackCount ?? x.playlist.itemCount);
      const sync = syncText(store, x);
      return [
        {
          type: "item" as const,
          id: p.ref.arg,
          match: p.name,
          data: p.ref,
          segs: [
            {
              text: `[${p.badge}]`,
              fg: p.badge === "Y" ? "ytm" : p.badge === "L" ? "ok" : "spot",
              bold: true,
              w: 6,
            },
            { text: p.name, bold: true, w: nw },
            {
              text: `${String(n).padStart(3)} ${n === 1 ? "track " : "tracks"}${mode}`,
              fg: "text_dim",
              w: 20,
            },
            { text: sync.text, fg: sync.fg, at: 26 + nw },
          ],
        },
      ];
    });
  },
  foot: () => "S = Spotify · Y = YT Music · L = local · S+Y = linked group",
  empty: () => "No playlists yet — log in on Accounts and sync",
  enter({ store }) {
    void store.refetchNow("playlists");
  },
  open(row, { store }) {
    if (row.type !== "item") return false;
    store.goView(row.data as ViewRef);
    return true;
  },
};

const playlistTracks = (s: Store, arg: string): PagedList<PlaylistItemView> =>
  s.paged<PlaylistItemView>(
    `playlist:${arg}`,
    (offset, limit) =>
      s.request(
        "playlists.get",
        arg.startsWith("g")
          ? { groupId: Number(arg.slice(1)), offset, limit }
          : { id: Number(arg), offset, limit },
      ),
    ["playlists", "library"],
  );

export const playlistView: ViewDef = {
  id: "playlist",
  kind: "tracks",
  title: ({ store, ref }) => playlistName(store, ref.arg),
  crumb: ({ store, ref }) => ["Playlists", playlistName(store, ref.arg)],
  sub({ store, ref }) {
    const x = subject(store, ref.arg);
    if (!x) return "";
    const mode = "group" in x ? ` ${x.group.mode}` : "";
    const services = "group" in x ? x.group.members.map((m) => m.service) : [x.playlist.service];
    return `[${badgeOf(services)}]${mode} · ${syncText(store, x).text}`;
  },
  rows: ({ store, ref }) => pagedTrackRows(playlistTracks(store, ref.arg)),
  foot: ({ store, ref }) => tracksFoot(playlistTracks(store, ref.arg)),
  empty: ({ store, ref }) =>
    playlistTracks(store, ref.arg).total === null ? "Loading…" : "This playlist is empty",
  enter: ({ store, ref }) => ensureFirst(playlistTracks(store, ref.arg)),
  visible: ({ store, ref }, from, to) => playlistTracks(store, ref.arg).ensure(from, to),
  context: ({ ref }) =>
    ref.arg.startsWith("g")
      ? { target: { group: Number(ref.arg.slice(1)) } }
      : { target: { playlist: Number(ref.arg) } },
};
