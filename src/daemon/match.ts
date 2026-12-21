import type { Database } from "bun:sqlite";
import * as v from "valibot";
import { getTracks } from "../db/repo/library.ts";
import { linksForTrack, storedCandidates } from "../db/repo/links.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type {
  MatchCandidatesView,
  MatchCandidateView,
  MatchFeaturesView,
} from "../ipc/protocol.ts";
import type { Resolver } from "./resolve.ts";
import { trackInfo } from "./trackinfo.ts";

/** match.candidates (fix-match dialog, PLAN §17.2): a track's YouTube Music candidates with their score terms. */

/** The stored `features` JSON (MatchFeatures from score.ts); older or foreign rows may lack terms. */
const StoredFeatures = v.looseObject({
  title: v.optional(v.number(), 0),
  artist: v.optional(v.number(), 0),
  duration: v.optional(v.number(), 0),
  type: v.optional(v.number(), 0),
  penalty: v.optional(v.number(), 0),
});

function featuresView(raw: unknown): MatchFeaturesView {
  const r = v.safeParse(StoredFeatures, raw);
  const f = r.success ? r.output : { title: 0, artist: 0, duration: 0, type: 0, penalty: 0 };
  return {
    title: f.title,
    artist: f.artist,
    duration: f.duration,
    type: f.type,
    penalty: f.penalty,
  };
}

/**
 * Stored candidates of a track, asking the matcher first when there are none, when `refresh`, or when they were
 * saved without the video details the dialog shows. Tracks that are only a local file have nothing to match.
 */
export async function matchCandidates(
  db: Database,
  resolver: Pick<Resolver, "refreshCandidates">,
  trackId: number,
  refresh: boolean,
): Promise<MatchCandidatesView> {
  const track = getTracks(db, [trackId])[0];
  if (!track) throw new RpcError(RpcCode.NOT_FOUND, `no track with id ${trackId}`);
  const link = linksForTrack(db, trackId, "ytmusic")[0] ?? null;
  const current = link && {
    videoId: link.externalId,
    method: link.method,
    confidence: link.confidence,
    pinned: link.pinned,
  };
  const info = trackInfo(db, track);
  if (info.local && info.services.length === 0)
    return { track: info, current: null, candidates: [] };

  let stored = storedCandidates(db, trackId, "ytmusic");
  if (refresh || stored.length === 0 || stored.some((c) => c.video === null)) {
    await resolver.refreshCandidates(trackId);
    stored = storedCandidates(db, trackId, "ytmusic");
  }
  return {
    track: info,
    current,
    candidates: stored.flatMap((c): MatchCandidateView[] => {
      const video = c.video;
      if (!video) return [];
      return [
        {
          videoId: c.externalId,
          title: video.title,
          channel: video.channel,
          durationMs: video.durationMs,
          deltaMs: video.durationMs - track.durationMs,
          kind: video.kind,
          score: c.score,
          features: featuresView(c.features),
          current: c.externalId === current?.videoId,
        },
      ];
    }),
  };
}
