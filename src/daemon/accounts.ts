import type { Database } from "bun:sqlite";
import { getGroup, type GroupRow } from "../db/repo/groups.ts";
import {
  type AccountService,
  getPlaylist,
  likedPage,
  listPlaylists,
  type PlaylistRow,
  playlistItemPage,
  playlistTrackIds,
} from "../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { PlaylistItemView, PlaylistView, TrackItemView } from "../ipc/protocol.ts";
import { trackInfoMap } from "./trackinfo.ts";

/** Read views over pulled account libraries (playlists.list/get, library.tracks view=liked). */

export function playlistView(r: PlaylistRow): PlaylistView {
  return {
    id: r.id,
    service: r.service,
    externalId: r.externalId,
    name: r.name,
    owner: r.owner,
    writable: r.writable,
    trackCount: r.trackCount,
    itemCount: r.itemCount,
    syncedAt: r.syncedAt,
    issues: r.issues,
  };
}

export function playlists(db: Database, service?: AccountService): { playlists: PlaylistView[] } {
  return { playlists: listPlaylists(db, service).map(playlistView) };
}

export function playlistPage(
  db: Database,
  id: number,
  offset: number,
  limit: number,
): { playlist: PlaylistView; items: PlaylistItemView[]; total: number } {
  const p = getPlaylist(db, id);
  if (!p) throw new RpcError(RpcCode.NOT_FOUND, `no playlist with id ${id}`);
  const rows = playlistItemPage(db, id, offset, limit);
  const tracks = trackInfoMap(
    db,
    rows.map((r) => r.trackId),
  );
  const items: PlaylistItemView[] = [];
  rows.forEach((r, i) => {
    const track = tracks.get(r.trackId);
    if (track) items.push({ index: offset + i, track, addedAt: r.addedAt });
  });
  return { playlist: playlistView(p), items, total: p.itemCount };
}

/** A linked group's tracks: the deduped union of its playlists (PLAN §7.3 `view`), the primary's order first. */
export function groupTrackIds(db: Database, g: GroupRow): number[] {
  const members = g.members
    .map((id) => getPlaylist(db, id))
    .filter((p) => p !== null)
    .sort((a, b) => Number(b.service === g.primary) - Number(a.service === g.primary));
  return [...new Set(members.flatMap((m) => playlistTrackIds(db, m.id)))];
}

/** `playlists.get {groupId}`: a page of a linked group's union (`playlist` is null: a group is no one playlist). */
export function groupPage(
  db: Database,
  groupId: number,
  offset: number,
  limit: number,
): { playlist: null; items: PlaylistItemView[]; total: number } {
  const g = getGroup(db, groupId);
  if (!g) throw new RpcError(RpcCode.NOT_FOUND, `no playlist group with id ${groupId}`);
  const ids = groupTrackIds(db, g);
  const page = ids.slice(offset, offset + limit);
  const tracks = trackInfoMap(db, page);
  const items: PlaylistItemView[] = [];
  page.forEach((id, i) => {
    const track = tracks.get(id);
    if (track) items.push({ index: offset + i, track, addedAt: null });
  });
  return { playlist: null, items, total: ids.length };
}

export function likedTracks(
  db: Database,
  service: AccountService | null,
  offset: number,
  limit: number,
): { items: TrackItemView[]; total: number } {
  const { rows, total } = likedPage(db, service, offset, limit);
  const tracks = trackInfoMap(
    db,
    rows.map((r) => r.trackId),
  );
  const items: TrackItemView[] = [];
  rows.forEach((r, i) => {
    const track = tracks.get(r.trackId);
    if (track) items.push({ index: offset + i, track, likedAt: r.likedAt });
  });
  return { items, total };
}
