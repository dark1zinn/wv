import type { Database } from "bun:sqlite";
import {
  albumExists,
  albumPage,
  albumTrackIds,
  artistExists,
  artistPage,
  artistTrackIds,
  getTracks,
  localTrackPage,
} from "../db/repo/library.ts";
import { kvGet, kvSet } from "../db/repo/kv.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { AlbumView, ArtistView, TrackItemView } from "../ipc/protocol.ts";
import type { ParsedParams } from "../ipc/schema.ts";
import { likedTracks } from "./accounts.ts";
import { trackInfos } from "./trackinfo.ts";

/** Catalog browsing for the TUI's library views (library.tracks/albums/artists) and its stored UI state (ui.*). */

type Page<T> = { items: T[]; total: number };

/** Catalog tracks in the given order as track list rows (`likedAt` belongs to the liked view only). */
function trackRows(db: Database, ids: number[], offset: number): TrackItemView[] {
  return trackInfos(db, getTracks(db, ids)).map((track, i) => ({
    index: offset + i,
    track,
    likedAt: null,
  }));
}

export function libraryTracks(
  db: Database,
  p: ParsedParams<"library.tracks">,
): Page<TrackItemView> {
  const { offset, limit } = p;
  switch (p.view) {
    case "liked":
      return likedTracks(db, p.service ?? null, offset, limit);
    case "local": {
      const page = localTrackPage(db, offset, limit);
      return { items: trackRows(db, page.ids, offset), total: page.total };
    }
    case "album":
    case "artist": {
      // The schema guarantees the id for these views.
      const id = p.id!;
      const album = p.view === "album";
      if (!(album ? albumExists(db, id) : artistExists(db, id)))
        throw new RpcError(RpcCode.NOT_FOUND, `no ${p.view} with id ${id}`);
      const ids = album ? albumTrackIds(db, id) : artistTrackIds(db, id);
      return { items: trackRows(db, ids.slice(offset, offset + limit), offset), total: ids.length };
    }
  }
}

export function libraryAlbums(db: Database, p: ParsedParams<"library.albums">): Page<AlbumView> {
  return albumPage(db, p.offset, p.limit);
}

export function libraryArtists(db: Database, p: ParsedParams<"library.artists">): Page<ArtistView> {
  return artistPage(db, p.offset, p.limit);
}

/** Largest UI state value kept (JSON bytes): recent searches and the like, not a cache. */
export const UI_VALUE_MAX_BYTES = 64 * 1024;

/** Stored values of the given `ui.*` keys; keys never set (or unreadable) are left out. */
export function uiGet(db: Database, keys: string[]): { values: Record<string, unknown> } {
  const values: Record<string, unknown> = {};
  for (const key of keys) {
    const raw = kvGet(db, key);
    if (raw === null) continue;
    try {
      values[key] = JSON.parse(raw);
    } catch {
      // Not ours to repair: the client sees it as unset and overwrites it.
    }
  }
  return { values };
}

export function uiSet(db: Database, key: string, value: unknown): { ok: true } {
  const json = JSON.stringify(value);
  if (json === undefined)
    throw new RpcError(RpcCode.INVALID_PARAMS, `${key}: the value must be JSON`);
  if (Buffer.byteLength(json) > UI_VALUE_MAX_BYTES)
    throw new RpcError(
      RpcCode.INVALID_PARAMS,
      `${key}: the value is over ${UI_VALUE_MAX_BYTES / 1024} KB`,
    );
  kvSet(db, key, json);
  return { ok: true };
}
