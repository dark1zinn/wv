/**
 * `match` worker (PLAN §12): YouTube Music metadata and library reads (InnerTube via youtubei.js) and matcher candidate
 * scoring, off the daemon's main thread. Results go back to the main thread, which owns every database write.
 */
import { type Logger, nullLogger } from "../core/log.ts";
import type { MatchTarget, ScoredCandidate } from "../core/match/score.ts";
import type {
  AccountInfo,
  AlbumDetail,
  ArtistDetail,
  LikedEntry,
  Page,
  PlaylistEntry,
  PlaylistRemoval,
  ProviderPlaylist,
  ProviderTrack,
  SearchKind,
  SearchResults,
} from "../providers/types.ts";
import { createYtMusicClient, type YtMusicClient } from "../providers/ytmusic/client.ts";
import { findCandidates } from "../providers/ytmusic/match.ts";
import type { Cookie } from "../tools/cookies.ts";
import { type LogEvent, serveWorker, workerLogger } from "./rpc.ts";

export type MatchApi = {
  /** Replaces the session: logged in with these youtube.com cookies, anonymous when null. */
  configure: { params: { cookies: Cookie[] | null }; result: void };
  search: { params: { q: string; kinds: SearchKind[]; limit: number }; result: SearchResults };
  track: { params: { id: string }; result: ProviderTrack | null };
  /** YouTube Music radio (automix) for a video, seed excluded; works anonymously. */
  radio: { params: { videoId: string; limit: number }; result: ProviderTrack[] };
  album: { params: { id: string }; result: AlbumDetail | null };
  artist: { params: { id: string }; result: ArtistDetail | null };
  candidates: { params: { target: MatchTarget }; result: ScoredCandidate[] };
  account: { params: Record<string, never>; result: AccountInfo };
  libraryPlaylists: { params: { cursor?: string }; result: Page<ProviderPlaylist> };
  playlist: { params: { id: string }; result: ProviderPlaylist | null };
  playlistItems: { params: { id: string; cursor?: string }; result: Page<PlaylistEntry> };
  likedTracks: { params: { cursor?: string }; result: Page<LikedEntry> };
  /** Songs only, best first; works anonymously. */
  searchTracks: { params: { q: string; limit: number }; result: ProviderTrack[] };
  setLiked: { params: { ids: string[]; liked: boolean }; result: void };
  playlistAdd: { params: { playlistId: string; ids: string[] }; result: void };
  playlistRemove: { params: { playlistId: string; items: PlaylistRemoval[] }; result: void };
  createPlaylist: { params: { name: string; description?: string }; result: string };
  /** Plain lyrics of a video, null when YTM shows none; works anonymously. */
  lyrics: { params: { videoId: string }; result: string | null };
};
export type MatchEvents = LogEvent;

if (!Bun.isMainThread) {
  let client: YtMusicClient | null = null;
  let cookies: Cookie[] | null = null;
  let log: Logger = nullLogger;
  const yt = (): YtMusicClient =>
    (client ??= createYtMusicClient({ log, ...(cookies ? { cookies } : {}) }));
  const emit = serveWorker<MatchApi, MatchEvents>({
    configure: (p) => {
      cookies = p.cookies;
      client = null;
    },
    search: (p) => yt().search(p.q, { kinds: p.kinds, limit: p.limit }),
    track: (p) => yt().track(p.id),
    radio: (p) => yt().radio(p.videoId, p.limit),
    album: (p) => yt().album(p.id),
    artist: (p) => yt().artist(p.id),
    candidates: (p) => findCandidates(yt(), p.target),
    account: () => yt().account(),
    libraryPlaylists: (p) => yt().libraryPlaylists(p.cursor),
    playlist: (p) => yt().playlist(p.id),
    playlistItems: (p) => yt().playlistItems(p.id, p.cursor),
    likedTracks: (p) => yt().likedTracks(p.cursor),
    searchTracks: (p) => yt().searchTracks(p.q, "song", p.limit),
    lyrics: (p) => yt().lyrics(p.videoId),
    setLiked: (p) => yt().setLiked(p.ids, p.liked),
    playlistAdd: (p) => yt().playlistAdd(p.playlistId, p.ids),
    playlistRemove: (p) => yt().playlistRemove(p.playlistId, p.items),
    createPlaylist: (p) =>
      yt().createPlaylist(
        p.name,
        p.description === undefined ? {} : { description: p.description },
      ),
  });
  log = workerLogger(emit, { worker: "match" });
}
