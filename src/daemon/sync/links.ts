import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/log.ts";
import { rankCandidates, THRESHOLDS } from "../../core/match/score.ts";
import { mergeTracks } from "../../db/repo/canonical.ts";
import { closeIssuesFor, isSkipped, raiseIssue } from "../../db/repo/groups.ts";
import { getTracks, type TrackView } from "../../db/repo/library.ts";
import { linkByExternalId, linksForTrack, upsertLink } from "../../db/repo/links.ts";
import type { AccountService } from "../../db/repo/playlists.ts";
import type { UnresolvedReason } from "../../ipc/protocol.ts";
import type { AccountProvider, ProviderTrack } from "../../providers/types.ts";
import { matchTarget } from "../catalog.ts";

/**
 * Canonical track → a service's own id, for writing to that service (PLAN §7.1, §7.2: writes need a link with
 * confidence ≥ 0.85). Existing confident links are used as they are; otherwise the service is searched (ISRC first
 * on Spotify, then "artist title") and the best candidate scored by the matcher (§10).
 */

const SEARCH_LIMIT = 5;
/**
 * Search results are reused this long, so a dry run and the run that follows decide on the same candidates (YouTube
 * Music's search answers differently from one request to the next).
 */
const SEARCH_TTL_MS = 10 * 60_000;
/** Methods that are certain whatever their stored confidence. */
const CERTAIN: Record<string, true> = { manual: true, exact: true, isrc: true };

export interface LinkResolution {
  trackId: number;
  externalId: string | null;
  /** Why there is no id (null id only); absent for tracks the user chose to skip there. */
  reason?: UnresolvedReason;
  /** Best candidate score when one was found but wasn't confident enough. */
  score?: number;
  /** The user resolved an earlier issue for this track and place as `skip`. */
  skipped?: boolean;
  /**
   * The service item found is already another canonical track's: the two are one song. A recording run merged them
   * into this id; a dry run only reports it. Either way the item is that track's, not a new one.
   */
  sameAs?: number;
}

export interface ResolveOptions {
  /** Playlist the tracks are for (scopes issues and skips), null for likes. */
  playlistId: number | null;
  /** Store new links and raise issues. False for dry runs, which must not change anything. */
  record: boolean;
}

export class LinkResolver {
  readonly #db: Database;
  readonly #log: Logger;
  readonly #now: () => number;
  readonly #searches = new Map<string, { at: number; found: ProviderTrack[] }>();

  readonly #onMerge: (keep: number, drop: number) => void;

  constructor(opts: {
    db: Database;
    log: Logger;
    now?: () => number;
    /** Two catalog tracks were merged into `keep` (the player follows `drop` there). */
    onMerge?: (keep: number, drop: number) => void;
  }) {
    this.#db = opts.db;
    this.#log = opts.log;
    this.#now = opts.now ?? Date.now;
    this.#onMerge = opts.onMerge ?? (() => {});
  }

  /** The confident link of a track on a service, if one is stored. */
  stored(trackId: number, service: AccountService): string | null {
    const best = linksForTrack(this.#db, trackId, service)[0];
    if (!best) return null;
    return CERTAIN[best.method] || best.confidence >= THRESHOLDS.merge ? best.externalId : null;
  }

  /** Resolve tracks one by one (provider search is rate-limited anyway). */
  async resolve(
    trackIds: number[],
    service: AccountService,
    provider: AccountProvider,
    opts: ResolveOptions,
  ): Promise<LinkResolution[]> {
    const views = new Map(getTracks(this.#db, trackIds).map((t) => [t.id, t]));
    const out: LinkResolution[] = [];
    for (const trackId of trackIds) {
      const known = this.stored(trackId, service);
      if (known) {
        out.push({ trackId, externalId: known });
        continue;
      }
      if (isSkipped(this.#db, service, trackId, opts.playlistId)) {
        out.push({ trackId, externalId: null, skipped: true });
        continue;
      }
      const t = views.get(trackId);
      if (!t) {
        out.push({ trackId, externalId: null, reason: "unmatched" });
        continue;
      }
      out.push(await this.#search(t, service, provider, opts));
    }
    return out;
  }

  async #search(
    t: TrackView,
    service: AccountService,
    provider: AccountProvider,
    opts: ResolveOptions,
  ): Promise<LinkResolution> {
    const db = this.#db;
    const queries: string[] = [];
    if (service === "spotify" && t.isrc) queries.push(`isrc:${t.isrc}`);
    queries.push([t.artists[0] ?? "", t.title].join(" ").trim());
    let best: { id: string; score: number; isrc: boolean } | null = null;
    for (const q of queries) {
      const found = await this.#searchCached(service, provider, q);
      // The same recording (ISRC) on the service is the link (PLAN §7.1 step 2).
      const sameIsrc = t.isrc
        ? found.find((c) => c.isrc?.toUpperCase() === t.isrc?.toUpperCase())
        : undefined;
      if (sameIsrc) {
        best = { id: sameIsrc.id, score: 1, isrc: true };
        break;
      }
      const top = rankCandidates(matchTarget(t), found)[0];
      if (top && (!best || top.score > best.score))
        best = { id: top.candidate.id, score: top.score, isrc: false };
      if (best && best.score >= THRESHOLDS.merge) break;
    }
    const now = this.#now();
    if (best && best.score >= THRESHOLDS.merge) {
      const owner = linkByExternalId(db, service, best.id);
      if (owner && owner.trackId !== t.id) {
        if (owner.method === "manual" || owner.pinned) {
          // The user said that item is a different song; don't link it here.
          best = { ...best, score: Math.min(best.score, THRESHOLDS.merge - 0.01) };
        } else {
          if (opts.record) {
            mergeTracks(db, owner.trackId, t.id, { manual: false });
            this.#onMerge(owner.trackId, t.id);
            this.#log.info("two catalog entries are one song; merged", {
              keep: owner.trackId,
              drop: t.id,
              service,
              id: best.id,
            });
          }
          return { trackId: t.id, externalId: best.id, sameAs: owner.trackId };
        }
      }
    }
    if (best && best.score >= THRESHOLDS.merge) {
      if (opts.record) {
        db.transaction(() => {
          upsertLink(
            db,
            {
              trackId: t.id,
              provider: service,
              externalId: best.id,
              kind: null,
              method: best.isrc ? "isrc" : "matcher",
              confidence: best.score,
            },
            now,
          );
          closeIssuesFor(db, service, t.id, now);
        })();
      }
      this.#log.debug("linked for writing", {
        track: t.id,
        service,
        id: best.id,
        score: best.score,
      });
      return { trackId: t.id, externalId: best.id };
    }
    const reason: UnresolvedReason =
      best && best.score >= THRESHOLDS.flag ? "low_confidence" : "unmatched";
    if (opts.record) {
      raiseIssue(
        db,
        {
          kind: reason,
          service,
          trackId: t.id,
          playlistId: opts.playlistId,
          detail: best
            ? `best candidate ${best.id} scored ${best.score.toFixed(2)}`
            : "no candidates",
        },
        now,
      );
    }
    return {
      trackId: t.id,
      externalId: null,
      reason,
      ...(best ? { score: Math.round(best.score * 100) / 100 } : {}),
    };
  }

  async #searchCached(
    service: AccountService,
    provider: AccountProvider,
    q: string,
  ): Promise<ProviderTrack[]> {
    const key = `${service}\u0000${q}`;
    const now = this.#now();
    const hit = this.#searches.get(key);
    if (hit && now - hit.at < SEARCH_TTL_MS) return hit.found;
    const found = await provider.searchTracks(q, SEARCH_LIMIT);
    this.#searches.set(key, { at: now, found });
    for (const [k, v] of this.#searches) if (now - v.at >= SEARCH_TTL_MS) this.#searches.delete(k);
    return found;
  }
}
