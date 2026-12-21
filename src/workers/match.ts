/**
 * `match` worker (PLAN §12): YouTube Music metadata (InnerTube via youtubei.js) and matcher candidate scoring, off the
 * daemon's main thread. Results go back to the main thread, which owns every database write.
 */
import { type Logger, nullLogger } from "../core/log.ts";
import type { MatchTarget, ScoredCandidate } from "../core/match/score.ts";
import { createYtMusicClient, type YtMusicClient } from "../providers/ytmusic/client.ts";
import { findCandidates } from "../providers/ytmusic/match.ts";
import type {
  AlbumDetail,
  ArtistDetail,
  ProviderTrack,
  SearchKind,
  SearchResults,
} from "../providers/types.ts";
import { type LogEvent, serveWorker, workerLogger } from "./rpc.ts";

export type MatchApi = {
  search: { params: { q: string; kinds: SearchKind[]; limit: number }; result: SearchResults };
  track: { params: { id: string }; result: ProviderTrack | null };
  album: { params: { id: string }; result: AlbumDetail | null };
  artist: { params: { id: string }; result: ArtistDetail | null };
  candidates: { params: { target: MatchTarget }; result: ScoredCandidate[] };
};
export type MatchEvents = LogEvent;

if (!Bun.isMainThread) {
  let client: YtMusicClient | null = null;
  let log: Logger = nullLogger;
  const yt = (): YtMusicClient => (client ??= createYtMusicClient({ log }));
  const emit = serveWorker<MatchApi, MatchEvents>({
    search: (p) => yt().search(p.q, { kinds: p.kinds, limit: p.limit }),
    track: (p) => yt().track(p.id),
    album: (p) => yt().album(p.id),
    artist: (p) => yt().artist(p.id),
    candidates: (p) => findCandidates(yt(), p.target),
  });
  log = workerLogger(emit, { worker: "match" });
}
