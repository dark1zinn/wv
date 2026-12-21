import type { Database } from "bun:sqlite";
import type { Logger } from "../core/log.ts";
import { type MatchTarget, scoreCandidate, THRESHOLDS } from "../core/match/score.ts";
import {
  albumTrackIds,
  artistTrackIds,
  fillTrackNumbers,
  getTracks,
  insertProviderTrack,
  similarTracks,
  type TrackView,
} from "../db/repo/library.ts";
import { linkByExternalId, upsertLink } from "../db/repo/links.ts";
import { getGroup } from "../db/repo/groups.ts";
import { getPlaylist, likedTrackIds, playlistTrackIds } from "../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { HitKind, ParsedParams } from "../ipc/schema.ts";
import type { ProviderTrack } from "../providers/types.ts";
import type { YtMusicApi } from "./ytmusic.ts";

/**
 * The canonical catalog (PLAN §7.1): turns provider items into canonical track ids and expands play/queue targets.
 */

export type Target = NonNullable<ParsedParams<"player.play">["target"]>;

/** A provider item a client can refer to without it being in the catalog yet: `ytmusic:<kind>:<id>`. */
export interface Ref {
  provider: "ytmusic";
  kind: HitKind;
  id: string;
}

const REF_RE = /^(ytmusic):(track|album|artist):(.+)$/;

export function formatRef(r: Ref): string {
  return `${r.provider}:${r.kind}:${r.id}`;
}

export function parseRef(s: string): Ref | null {
  const m = REF_RE.exec(s);
  return m ? { provider: m[1] as Ref["provider"], kind: m[2] as HitKind, id: m[3]! } : null;
}

export function matchTarget(t: TrackView): MatchTarget {
  return {
    title: t.title,
    artists: t.artists,
    album: t.album,
    durationMs: t.durationMs,
    isrc: t.isrc,
  };
}

export class Catalog {
  readonly #db: Database;
  readonly #log: Logger;
  readonly #yt: YtMusicApi | null;
  readonly #now: () => number;

  constructor(opts: { db: Database; log: Logger; ytmusic: YtMusicApi | null; now?: () => number }) {
    this.#db = opts.db;
    this.#log = opts.log;
    this.#yt = opts.ytmusic;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Canonical track for a provider track (PLAN §7.1): an existing link, then ISRC, then a confident (≥ 0.85) match
   * against similar catalog tracks, else a new canonical track. The provider link is recorded in every case.
   */
  importTrack(t: ProviderTrack): number {
    const db = this.#db;
    return db.transaction(() => {
      const existing = linkByExternalId(db, t.provider, t.id);
      if (existing) {
        fillTrackNumbers(db, existing.trackId, t);
        return existing.trackId;
      }
      const now = this.#now();
      const link = (trackId: number, method: "exact" | "isrc" | "matcher", confidence: number) => {
        fillTrackNumbers(db, trackId, t);
        upsertLink(
          db,
          {
            trackId,
            provider: t.provider,
            externalId: t.id,
            kind: t.kind ?? null,
            method,
            confidence,
          },
          now,
        );
        return trackId;
      };
      if (t.isrc) {
        const byIsrc = db
          .query<{ id: number }, [string]>("SELECT id FROM tracks WHERE isrc = ? LIMIT 1")
          .get(t.isrc);
        if (byIsrc) return link(byIsrc.id, "isrc", 1);
      }
      const artists = t.artists.map((a) => a.name);
      let best: { id: number; score: number } | null = null;
      for (const c of similarTracks(db, t.title, artists)) {
        const s = scoreCandidate(matchTarget(c), t);
        if (s && s.score >= THRESHOLDS.merge && (!best || s.score > best.score))
          best = { id: c.id, score: s.score };
      }
      if (best) {
        this.#log.debug("provider track merged into the catalog", {
          provider: t.provider,
          id: t.id,
          track: best.id,
          score: best.score,
        });
        return link(best.id, "matcher", best.score);
      }
      return link(insertProviderTrack(db, t, now), "exact", 1);
    })();
  }

  #yt_(): YtMusicApi {
    if (!this.#yt)
      throw new RpcError(RpcCode.UNSUPPORTED, "YouTube Music is disabled (providers.ytmusic)");
    return this.#yt;
  }

  async #expandRef(ref: Ref): Promise<number[]> {
    const yt = this.#yt_();
    const missing = () =>
      new RpcError(RpcCode.NOT_FOUND, `YouTube Music has no ${ref.kind} ${ref.id}`);
    switch (ref.kind) {
      case "track": {
        const t = await yt.track(ref.id);
        if (!t) throw missing();
        return [this.importTrack(t)];
      }
      case "album": {
        const a = await yt.album(ref.id);
        if (!a || a.tracks.length === 0) throw missing();
        return a.tracks.map((t) => this.importTrack(t));
      }
      case "artist": {
        const a = await yt.artist(ref.id);
        if (!a || a.topTracks.length === 0) throw missing();
        return a.topTracks.map((t) => this.importTrack(t));
      }
    }
  }

  /** Track ids behind a play/queue target, in play order. */
  async expand(target: Target): Promise<number[]> {
    if ("ref" in target) {
      const ref = parseRef(target.ref);
      if (!ref) throw new RpcError(RpcCode.INVALID_PARAMS, `not a valid ref: ${target.ref}`);
      return this.#expandRef(ref);
    }
    const db = this.#db;
    if ("playlist" in target) {
      const p = getPlaylist(db, target.playlist);
      if (!p) throw new RpcError(RpcCode.NOT_FOUND, `no playlist with id ${target.playlist}`);
      const ids = playlistTrackIds(db, p.id);
      if (ids.length === 0)
        throw new RpcError(
          RpcCode.NOT_FOUND,
          p.syncedAt === null
            ? `playlist "${p.name}" hasn't been synced yet; run wv sync`
            : `playlist "${p.name}" is empty`,
        );
      return ids;
    }
    if ("group" in target) {
      const g = getGroup(db, target.group);
      if (!g) throw new RpcError(RpcCode.NOT_FOUND, `no playlist group with id ${target.group}`);
      // The deduped union (PLAN §7.3 `view`): the primary's order, then the others' extra tracks.
      const members = g.members
        .map((id) => getPlaylist(db, id))
        .filter((p) => p !== null)
        .sort((a, b) => Number(b.service === g.primary) - Number(a.service === g.primary));
      const ids = [...new Set(members.flatMap((m) => playlistTrackIds(db, m.id)))];
      if (ids.length === 0)
        throw new RpcError(RpcCode.NOT_FOUND, `playlist group "${g.name}" is empty`);
      return ids;
    }
    if ("liked" in target) {
      const ids = likedTrackIds(db, target.service ?? null);
      if (ids.length === 0)
        throw new RpcError(
          RpcCode.NOT_FOUND,
          "no liked tracks; log in with wv login and run wv sync",
        );
      return ids;
    }
    const ids =
      target.kind === "track"
        ? getTracks(db, [target.id]).map((t) => t.id)
        : target.kind === "album"
          ? albumTrackIds(db, target.id)
          : artistTrackIds(db, target.id);
    if (ids.length === 0)
      throw new RpcError(RpcCode.NOT_FOUND, `no ${target.kind} with id ${target.id}`);
    return ids;
  }
}
