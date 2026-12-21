import type { Database } from "bun:sqlite";
import { getTracks } from "../db/repo/library.ts";
import {
  type AccountService,
  getPlaylist,
  likedPage,
  listPlaylists,
  type PlaylistRow,
  playlistItemPage,
} from "../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { LikedItemView, PlaylistItemView, PlaylistView } from "../ipc/protocol.ts";
import { trackInfo } from "./player.ts";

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
  const tracks = new Map(
    getTracks(
      db,
      rows.map((r) => r.trackId),
    ).map((t) => [t.id, t]),
  );
  const items: PlaylistItemView[] = [];
  rows.forEach((r, i) => {
    const t = tracks.get(r.trackId);
    if (t) items.push({ index: offset + i, track: trackInfo(t), addedAt: r.addedAt });
  });
  return { playlist: playlistView(p), items, total: p.itemCount };
}

export function likedTracks(
  db: Database,
  service: AccountService | null,
  offset: number,
  limit: number,
): { items: LikedItemView[]; total: number } {
  const { rows, total } = likedPage(db, service, offset, limit);
  const tracks = new Map(
    getTracks(
      db,
      rows.map((r) => r.trackId),
    ).map((t) => [t.id, t]),
  );
  const items: LikedItemView[] = [];
  rows.forEach((r, i) => {
    const t = tracks.get(r.trackId);
    if (t)
      items.push({
        index: offset + i,
        track: trackInfo(t),
        likedAt: r.likedAt,
        services: r.services,
      });
  });
  return { items, total };
}
