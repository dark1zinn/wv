import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import type { MatchFeatures, MatchTarget, ScoredCandidate } from "../../../src/core/match/score.ts";
import { matchCandidates } from "../../../src/daemon/match.ts";
import { Resolver } from "../../../src/daemon/resolve.ts";
import type { StreamSource } from "../../../src/daemon/streams.ts";
import { openDb } from "../../../src/db/index.ts";
import { insertProviderTrack, upsertScannedFile } from "../../../src/db/repo/library.ts";
import { getCachedStream, saveCandidates, upsertLink } from "../../../src/db/repo/links.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import type { ResolvedStream } from "../../../src/tools/ytdlp.ts";

const NOW = 1_800_000_000_000;

let db: Database;
let yt: { calls: MatchTarget[]; results: ScoredCandidate[] };
let streams: StreamSource & { calls: string[] };

function feat(over: Partial<MatchFeatures> = {}): MatchFeatures {
  return {
    title: 1,
    artist: 0.9,
    allArtists: true,
    duration: 1,
    durationDeltaMs: 0,
    type: 0.08,
    penalty: 0,
    variants: [],
    ...over,
  };
}

function video(id: string, kind: ProviderTrack["kind"], durationMs: number): ProviderTrack {
  return {
    provider: "ytmusic",
    id,
    title: `Song (${id})`,
    artists: [{ name: "Artist" }],
    durationMs,
    kind,
  };
}

function resolver(withYt = true) {
  return new Resolver({
    db,
    log: nullLogger,
    sources: () => ["local", "ytmusic"],
    ytmusic: withYt
      ? {
          candidates: async (t) => {
            yt.calls.push(t);
            return yt.results;
          },
        }
      : null,
    streams,
    now: () => NOW,
  });
}

/** A Spotify-liked track with no video yet. */
function remoteTrack(): number {
  return db.transaction(() => {
    const id = insertProviderTrack(
      db,
      {
        provider: "spotify",
        id: "sp1",
        title: "Song",
        artists: [{ name: "Artist" }],
        durationMs: 200_000,
      },
      NOW,
    );
    upsertLink(
      db,
      {
        trackId: id,
        provider: "spotify",
        externalId: "sp1",
        kind: null,
        method: "exact",
        confidence: 1,
      },
      NOW,
    );
    return id;
  })();
}

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  yt = {
    calls: [],
    results: [
      { candidate: video("song1", "song", 201_000), score: 0.93, features: feat() },
      {
        candidate: video("omv1", "video", 195_000),
        score: 0.8,
        features: feat({ type: 0.04, duration: 0.6 }),
      },
      {
        candidate: video("ugc1", "video", 260_000),
        score: 0.4,
        features: feat({ type: -0.02, penalty: -0.25 }),
      },
    ],
  };
  const calls: string[] = [];
  streams = {
    format: "bestaudio",
    calls,
    resolve: async (videoId): Promise<ResolvedStream> => {
      calls.push(videoId);
      return {
        url: `https://gv/${videoId}`,
        headers: {},
        expiresAt: NOW + 6 * 3_600_000,
        format: { codec: "opus", bitrateKbps: 141 },
        formatId: "251",
        durationMs: null,
        availableAt: NOW,
      };
    },
  };
});

describe("match.candidates", () => {
  test("asks the matcher when nothing is stored, then serves the stored candidates", async () => {
    const id = remoteTrack();
    const view = await matchCandidates(db, resolver(), id, false);
    expect(view.current).toBeNull();
    expect(view.track).toMatchObject({ id, services: ["spotify"] });
    expect(view.candidates).toEqual([
      {
        videoId: "song1",
        title: "Song (song1)",
        channel: "Artist",
        durationMs: 201_000,
        deltaMs: 1000,
        kind: "song",
        score: 0.93,
        features: { title: 1, artist: 0.9, duration: 1, type: 0.08, penalty: 0 },
        current: false,
      },
      expect.objectContaining({ videoId: "omv1", kind: "video · official artist", deltaMs: -5000 }),
      expect.objectContaining({
        videoId: "ugc1",
        kind: "video",
        features: expect.objectContaining({ penalty: -0.25 }),
      }),
    ]);
    expect(yt.calls).toHaveLength(1);

    await matchCandidates(db, resolver(), id, false);
    expect(yt.calls).toHaveLength(1);
    yt.results = yt.results.slice(1);
    const fresh = await matchCandidates(db, resolver(), id, true);
    expect(yt.calls).toHaveLength(2);
    expect(fresh.candidates.map((c) => c.videoId)).toEqual(["omv1", "ugc1"]);
  });

  test("marks the track's current link and describes it", async () => {
    const id = remoteTrack();
    upsertLink(
      db,
      {
        trackId: id,
        provider: "ytmusic",
        externalId: "omv1",
        kind: "video",
        method: "matcher",
        confidence: 0.8,
      },
      NOW,
    );
    const view = await matchCandidates(db, resolver(), id, false);
    expect(view.current).toEqual({
      videoId: "omv1",
      method: "matcher",
      confidence: 0.8,
      pinned: false,
    });
    expect(view.candidates.filter((c) => c.current).map((c) => c.videoId)).toEqual(["omv1"]);
    expect(view.track.confidence).toBe(0.8);
  });

  test("candidates stored without video details are fetched again", async () => {
    const id = remoteTrack();
    saveCandidates(db, id, "ytmusic", [{ externalId: "old", score: 0.9, features: feat() }], NOW);
    const view = await matchCandidates(db, resolver(), id, false);
    expect(yt.calls).toHaveLength(1);
    expect(view.candidates[0]?.videoId).toBe("song1");
  });

  test("a local-only track has nothing to match; unknown ids are NOT_FOUND", async () => {
    const id = upsertScannedFile(
      db,
      {
        path: "/m/own.flac",
        size: 1,
        mtimeMs: 0,
        quickHash: "h",
        format: "flac",
        bitrate: null,
        durationMs: 100_000,
        title: "Own",
        artists: ["Me"],
        album: null,
        albumArtist: null,
        year: null,
        trackNo: null,
        discNo: null,
        isrc: null,
        rgTrackGain: null,
      },
      NOW,
    );
    expect(await matchCandidates(db, resolver(), id, true)).toMatchObject({
      current: null,
      candidates: [],
    });
    expect(yt.calls).toHaveLength(0);
    await expect(matchCandidates(db, resolver(), 999, false)).rejects.toMatchObject({
      code: RpcCode.NOT_FOUND,
    });
  });

  test("without YouTube Music a refresh is UNSUPPORTED", async () => {
    await expect(matchCandidates(db, resolver(false), remoteTrack(), true)).rejects.toMatchObject({
      code: RpcCode.UNSUPPORTED,
    });
  });
});

describe("preview streams", () => {
  test("are cached with their codec, which a cached play still reports", async () => {
    const r = resolver();
    expect(await r.stream("vid")).toMatchObject({
      kind: "url",
      url: "https://gv/vid",
      format: { codec: "opus", bitrateKbps: 141 },
    });
    expect(getCachedStream(db, "ytmusic", "vid", "bestaudio")?.audio).toEqual({
      codec: "opus",
      bitrateKbps: 141,
    });
    expect(await r.stream("vid")).toMatchObject({ format: { codec: "opus", bitrateKbps: 141 } });
    expect(streams.calls).toEqual(["vid"]);
  });
});
