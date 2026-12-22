import { describe, expect, test } from "bun:test";
import type { MatchTarget } from "../../../src/core/match/score.ts";
import type { YtMusicClient } from "../../../src/providers/ytmusic/client.ts";
import { candidateQuery, findCandidates } from "../../../src/providers/ytmusic/match.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";

interface Call {
  q: string;
  filter: "song" | "video";
  limit: number;
}

function fakeClient(results: Record<string, ProviderTrack[]>): {
  client: YtMusicClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const unused = (): never => {
    throw new Error("not used by findCandidates");
  };
  const client: YtMusicClient = {
    search: unused,
    track: unused,
    radio: unused,
    album: unused,
    artist: unused,
    account: unused,
    libraryPlaylists: unused,
    playlist: unused,
    playlistItems: unused,
    likedTracks: unused,
    setLiked: unused,
    playlistAdd: unused,
    playlistRemove: unused,
    createPlaylist: unused,
    lyrics: unused,
    async searchTracks(q, filter, limit) {
      calls.push({ q, filter, limit });
      return (results[`${filter}:${q}`] ?? []).slice(0, limit);
    },
  };
  return { client, calls };
}

function yt(id: string, title: string, over: Partial<ProviderTrack> = {}): ProviderTrack {
  return {
    provider: "ytmusic",
    id,
    title,
    artists: [{ name: "Daft Punk" }],
    durationMs: 369_000,
    kind: "song",
    ...over,
  };
}

const target: MatchTarget = {
  title: "Get Lucky (feat. Pharrell Williams & Nile Rodgers) - Radio Edit",
  artists: ["Daft Punk", "Pharrell Williams"],
  durationMs: 369_000,
  isrc: "USQX91300108",
};

describe("candidateQuery", () => {
  test("primary artist and title without feat. credits", () => {
    expect(
      candidateQuery({
        title: "Lean On (feat. MØ & DJ Snake)",
        artists: ["Major Lazer & DJ Snake"],
        durationMs: 1,
      }),
    ).toBe("Major Lazer lean on");
  });
});

describe("findCandidates", () => {
  const q = candidateQuery(target);

  test("ISRC and songs searches; no videos when the best song scores ≥ 0.8", async () => {
    const { client, calls } = fakeClient({
      "song:USQX91300108": [yt("a", "Get Lucky (Radio Edit)")],
      [`song:${q}`]: [yt("a", "Get Lucky (Radio Edit)"), yt("b", "Get Lucky (Live)")],
    });
    const ranked = await findCandidates(client, target);
    expect(calls).toEqual([
      { q: "USQX91300108", filter: "song", limit: 5 },
      { q, filter: "song", limit: 5 },
    ]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["a", "b"]);
    expect(ranked[0]!.score).toBeGreaterThanOrEqual(0.8);
  });

  test("falls back to the top 3 videos when the songs are weak; dedupes by id", async () => {
    const { client, calls } = fakeClient({
      [`song:${q}`]: [
        yt("x", "Get Lucky (Karaoke Version)", { artists: [{ name: "Karaoke Hits" }] }),
      ],
      [`video:${q}`]: [
        yt("v", "Daft Punk - Get Lucky (Official Video)", { kind: "video", durationMs: 371_000 }),
        yt("x", "Get Lucky (Karaoke Version)", { artists: [{ name: "Karaoke Hits" }] }),
        yt("far", "Get Lucky (Full Album Mix)", { kind: "video", durationMs: 600_000 }),
      ],
    });
    const ranked = await findCandidates(client, { ...target, isrc: null });
    expect(calls.map((c) => `${c.filter}:${c.limit}`)).toEqual(["song:5", "video:3"]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["v", "x"]);
  });
});
