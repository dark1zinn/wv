import type { Database } from "bun:sqlite";
import type { Config } from "../../core/config/schema.ts";
import {
  createGroup,
  deleteGroup,
  getGroup,
  getIssue,
  type IssueRow,
  openIssues,
} from "../../db/repo/groups.ts";
import {
  type AccountService,
  getPlaylist,
  listPlaylists,
  type PlaylistRow,
} from "../../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import type {
  GroupPlanView,
  GroupView,
  IssueView,
  PlaylistView,
  TrackInfo,
} from "../../ipc/protocol.ts";
import type { ParsedParams } from "../../ipc/schema.ts";
import { SERVICE_OF } from "../../providers/types.ts";
import { playlistView } from "../accounts.ts";
import { trackInfoMap } from "../trackinfo.ts";
import type { GroupSync } from "./groups.ts";

/** Group, issue and playlist-creation requests (PLAN §7.3, §7.4) that don't need a sync run. */

/** The service whose order wins by default: the first account service in `providers.metadata`. */
export function defaultPrimary(config: Config, services: AccountService[]): AccountService {
  for (const id of config.providers.metadata) {
    const s = SERVICE_OF[id];
    if (s !== "local" && services.includes(s)) return s;
  }
  return services[0]!;
}

export async function linkPlaylists(
  db: Database,
  config: Config,
  groups: GroupSync,
  p: ParsedParams<"playlists.link">,
): Promise<{ group: GroupView; plan: GroupPlanView | null }> {
  const rows = p.ids.map((id) => {
    const row = getPlaylist(db, id);
    if (!row) throw new RpcError(RpcCode.NOT_FOUND, `no playlist with id ${id}`);
    return row;
  });
  const services = rows.map((r) => r.service);
  if (new Set(services).size !== rows.length)
    throw new RpcError(
      RpcCode.INVALID_PARAMS,
      "link playlists of different services (one per service)",
    );
  if (rows.length > 2)
    throw new RpcError(
      RpcCode.UNSUPPORTED,
      "a group links two playlists (one Spotify, one YouTube Music)",
    );
  const grouped = rows.find((r) => groupOf(db, r.id) !== null);
  if (grouped)
    throw new RpcError(
      RpcCode.INVALID_PARAMS,
      `"${grouped.name}" is already in a group; unlink it first`,
    );
  const primary = p.primary ?? defaultPrimary(config, services);
  if (!services.includes(primary))
    throw new RpcError(RpcCode.INVALID_PARAMS, `none of the playlists is on ${primary}`);
  if (p.mode !== "view") {
    const mustWrite = p.mode === "mirror" ? rows : rows.filter((r) => r.service !== primary);
    const readOnly = mustWrite.find((r) => !r.writable);
    if (readOnly)
      throw new RpcError(
        RpcCode.INVALID_PARAMS,
        `"${readOnly.name}" on ${readOnly.service} isn't editable by your account; use --mode view or push from it`,
      );
  }
  const g = createGroup(db, {
    name: p.name ?? rows[0]!.name,
    mode: p.mode,
    primary,
    members: p.ids,
  });
  const preview = p.mode === "view" ? null : await groups.dryRun(g);
  return { group: groups.view(g), plan: preview?.plan ?? null };
}

function groupOf(db: Database, playlistId: number): number | null {
  return (
    db
      .query<{ group_id: number | null }, [number]>("SELECT group_id FROM playlists WHERE id = ?")
      .get(playlistId)?.group_id ?? null
  );
}

export function unlinkGroup(db: Database, groupId: number): { ok: true } {
  if (!getGroup(db, groupId))
    throw new RpcError(RpcCode.NOT_FOUND, `no playlist group with id ${groupId}`);
  deleteGroup(db, groupId);
  return { ok: true };
}

/** Ungrouped playlists on different services with the same name (PLAN §7.3: auto-suggested links). */
export function suggestLinks(db: Database): { pairs: { a: PlaylistView; b: PlaylistView }[] } {
  const free = listPlaylists(db).filter((p) => groupOf(db, p.id) === null);
  const byName = new Map<string, PlaylistRow[]>();
  for (const p of free) {
    const key = p.name.trim().toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  const pairs: { a: PlaylistView; b: PlaylistView }[] = [];
  for (const list of byName.values()) {
    const spotify = list.find((p) => p.service === "spotify");
    const ytm = list.find((p) => p.service === "ytmusic");
    if (spotify && ytm) pairs.push({ a: playlistView(spotify), b: playlistView(ytm) });
  }
  return { pairs };
}

/** `tracks` holds the issue's track when a caller batched them (see {@link issues}). */
export function issueView(
  db: Database,
  i: IssueRow,
  tracks: Map<number, TrackInfo> = trackInfoMap(db, i.trackId === null ? [] : [i.trackId]),
): IssueView {
  const pl = i.playlistId === null ? null : getPlaylist(db, i.playlistId);
  return {
    id: i.id,
    kind: i.kind,
    service: i.service,
    track: (i.trackId !== null && tracks.get(i.trackId)) || null,
    playlist: pl ? { id: pl.id, name: pl.name } : null,
    detail: i.detail,
    createdAt: i.createdAt,
  };
}

export function issues(db: Database): { issues: IssueView[] } {
  const open = openIssues(db);
  const tracks = trackInfoMap(
    db,
    open.flatMap((i) => (i.trackId === null ? [] : [i.trackId])),
  );
  return { issues: open.map((i) => issueView(db, i, tracks)) };
}

export function requireIssue(db: Database, id: number): IssueRow {
  const i = getIssue(db, id);
  if (!i) throw new RpcError(RpcCode.NOT_FOUND, `no sync issue ${id}`);
  return i;
}
