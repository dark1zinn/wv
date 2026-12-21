import { describe, expect, test } from "bun:test";
import {
  durationScore,
  type MatchTarget,
  rankCandidates,
  scoreCandidate,
  THRESHOLDS,
  variantMismatches,
} from "../../../src/core/match/score.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";

const target: MatchTarget = {
  title: "Get Lucky (feat. Pharrell Williams & Nile Rodgers)",
  artists: ["Daft Punk"],
  album: "Random Access Memories",
  durationMs: 369_000,
};

function track(over: Partial<ProviderTrack> & { title: string }): ProviderTrack {
  return {
    provider: "ytmusic",
    id: over.id ?? "vid",
    artists: [{ name: "Daft Punk" }, { name: "Pharrell Williams" }, { name: "Nile Rodgers" }],
    durationMs: 369_000,
    kind: "song",
    ...over,
  };
}

function score(t: MatchTarget, c: ProviderTrack) {
  const r = scoreCandidate(t, c);
  if (r === null) throw new Error("rejected");
  return r;
}

describe("scoreCandidate", () => {
  test("an exact song match scores 1 and every feature explains it", () => {
    const r = score(
      target,
      track({ title: "Get Lucky (feat. Pharrell Williams and Nile Rodgers)" }),
    );
    expect(r.features).toEqual({
      title: 1,
      artist: 1,
      allArtists: true,
      duration: 1,
      durationDeltaMs: 0,
      type: 0.08,
      penalty: 0,
      variants: [],
    });
    expect(r.score).toBeCloseTo(1, 10);
  });

  test("score is the weighted sum of the features", () => {
    const r = score(
      { title: "Hello", artists: ["Adele"], durationMs: 295_000 },
      track({
        title: "Hello (Live)",
        artists: [{ name: "Adele" }],
        durationMs: 300_000,
        kind: "video",
      }),
    );
    const f = r.features;
    expect(r.score).toBeCloseTo(
      0.45 * f.title + 0.25 * f.artist + 0.22 * f.duration + f.type + f.penalty,
      10,
    );
    expect(f.variants).toEqual(["live"]);
    expect(f.penalty).toBe(-0.25);
  });

  describe("duration", () => {
    test("full credit within 2 s, linear to 0 at 10 s, 0 up to 15 s", () => {
      expect(durationScore(0)).toBe(1);
      expect(durationScore(-2000)).toBe(1);
      expect(durationScore(6000)).toBeCloseTo(0.5, 10);
      expect(durationScore(-10_000)).toBe(0);
      expect(durationScore(15_000)).toBe(0);
    });

    test("more than 15 s apart is rejected", () => {
      expect(durationScore(15_001)).toBeNull();
      expect(scoreCandidate(target, track({ title: "Get Lucky", durationMs: 248_000 }))).toBeNull();
      expect(scoreCandidate(target, track({ title: "Get Lucky", durationMs: 384_001 }))).toBeNull();
    });

    test("delta is candidate minus target", () => {
      expect(
        score(target, track({ title: "Get Lucky", durationMs: 365_000 })).features,
      ).toMatchObject({
        durationDeltaMs: -4000,
        duration: 0.75,
      });
    });
  });

  describe("title", () => {
    test("ignores noise, remaster suffixes and feat. credits", () => {
      const t = {
        title: "Hey Jude - Remastered 2015",
        artists: ["The Beatles"],
        durationMs: 425_000,
      };
      const c = track({
        title: "Hey Jude (Official Video)",
        artists: [{ name: "The Beatles" }],
        durationMs: 425_000,
      });
      expect(score(t, c).features.title).toBe(1);
    });

    test("different titles score low", () => {
      const r = score(target, track({ title: "Instant Crush" }));
      expect(r.features.title).toBeLessThan(0.5);
      expect(r.score).toBeLessThan(THRESHOLDS.flag + 0.2);
    });
  });

  describe("artist", () => {
    test("all target artists matched gets the bonus", () => {
      const t: MatchTarget = {
        title: "One Kiss",
        artists: ["Calvin Harris", "Dua Lipa"],
        durationMs: 214_000,
      };
      const both = score(
        t,
        track({
          title: "One Kiss",
          artists: [{ name: "Calvin Harris & Dua Lipa" }],
          durationMs: 214_000,
        }),
      );
      const one = score(
        t,
        track({ title: "One Kiss", artists: [{ name: "Calvin Harris" }], durationMs: 214_000 }),
      );
      expect(both.features).toMatchObject({ artist: 1, allArtists: true });
      expect(one.features.allArtists).toBe(false);
      expect(one.features.artist).toBeCloseTo(0.85, 10);
    });

    test("feat. credits in either title count as artists", () => {
      const t: MatchTarget = {
        title: "Lean On (feat. MØ & DJ Snake)",
        artists: ["Major Lazer"],
        durationMs: 176_000,
      };
      const c = track({
        title: "Lean On",
        artists: [{ name: "Major Lazer" }, { name: "MØ" }, { name: "DJ Snake" }],
        durationMs: 176_000,
      });
      expect(score(t, c).features).toMatchObject({ artist: 1, allArtists: true });
      const reverse = score(
        { title: "Lean On", artists: ["Major Lazer", "MØ", "DJ Snake"], durationMs: 176_000 },
        track({
          title: "Lean On (feat. MØ & DJ Snake)",
          artists: [{ name: "Major Lazer" }],
          durationMs: 176_000,
        }),
      );
      expect(reverse.features.allArtists).toBe(true);
    });

    test("channel decorations and a leading 'The' are ignored", () => {
      const t: MatchTarget = {
        title: "Mr. Brightside",
        artists: ["The Killers"],
        durationMs: 222_000,
      };
      for (const name of ["TheKillersVEVO", "The Killers - Topic", "Killers"]) {
        expect(
          score(t, track({ title: "Mr. Brightside", artists: [{ name }], durationMs: 222_000 }))
            .features.artist,
        ).toBe(1);
      }
    });

    test("a video title's leading 'Artist - ' credits the artist", () => {
      const t: MatchTarget = { title: "Ton amoureuse", artists: ["Vitaa"], durationMs: 192_000 };
      const c = track({
        title: "Vitaa - Ton amoureuse (Live)",
        artists: [{ name: "Deezer France" }],
        durationMs: 192_000,
        kind: "video",
      });
      expect(score(t, c).features).toMatchObject({ artist: 1, allArtists: true, type: -0.02 });
      // Songs are credited by their artist list only.
      expect(score(t, { ...c, kind: "song" }).features.allArtists).toBe(false);
    });

    test("a different artist scores low", () => {
      const t: MatchTarget = { title: "Hello", artists: ["Lionel Richie"], durationMs: 251_000 };
      const r = score(
        t,
        track({ title: "Hello", artists: [{ name: "Adele" }], durationMs: 251_000 }),
      );
      expect(r.features.allArtists).toBe(false);
      expect(r.features.artist).toBeLessThan(0.5);
    });
  });

  describe("type", () => {
    const t: MatchTarget = { title: "Someone Like You", artists: ["Adele"], durationMs: 285_000 };
    const base = { title: "Someone Like You", durationMs: 285_000 };

    test("song +0.08", () => {
      expect(
        score(t, track({ ...base, kind: "song", artists: [{ name: "Adele" }] })).features.type,
      ).toBe(0.08);
    });

    test("official artist channel video +0.04", () => {
      for (const name of ["Adele", "AdeleVEVO", "Adele Official"]) {
        expect(score(t, track({ ...base, kind: "video", artists: [{ name }] })).features.type).toBe(
          0.04,
        );
      }
    });

    test("other video −0.02", () => {
      expect(
        score(t, track({ ...base, kind: "video", artists: [{ name: "Lyrics Hub" }] })).features
          .type,
      ).toBe(-0.02);
    });
  });

  describe("variants", () => {
    test("mismatched markers are listed and penalized −0.25 each", () => {
      const t: MatchTarget = { title: "Daylight", artists: ["David Kushner"], durationMs: 212_000 };
      const one = score(
        t,
        track({
          title: "Daylight (Sped Up)",
          artists: [{ name: "David Kushner" }],
          durationMs: 212_000,
        }),
      );
      expect(one.features).toMatchObject({ variants: ["sped up"], penalty: -0.25 });
    });

    test("penalty is capped at −0.5", () => {
      expect(variantMismatches("song", "song live acoustic karaoke cover")).toEqual([
        "live",
        "cover",
        "acoustic",
        "karaoke",
      ]);
      const t: MatchTarget = { title: "Song", artists: ["A"], durationMs: 200_000 };
      const r = score(
        t,
        track({
          title: "Song (Live Acoustic Karaoke Cover)",
          artists: [{ name: "A" }],
          durationMs: 200_000,
        }),
      );
      expect(r.features.penalty).toBe(-0.5);
    });

    test("markers present in both titles don't count; inside a base title occurrences do", () => {
      expect(variantMismatches("Live Forever", "Live Forever - Remastered")).toEqual([]);
      expect(variantMismatches("Live Forever", "Live Forever (Live)")).toEqual(["live"]);
      expect(variantMismatches("Alive", "Olive")).toEqual([]);
      expect(variantMismatches("Song (Remix)", "Song - Remixed")).toEqual([]);
      expect(
        variantMismatches(
          "Last Request (Live; Acoustic)",
          "Last Request [Live] [Acoustic] (Live; Acoustic)",
        ),
      ).toEqual([]);
    });

    test("sessions, re-recordings and demos are versions too", () => {
      expect(variantMismatches("Budapest (Deezer Session)", "Budapest")).toEqual(["session"]);
      expect(
        variantMismatches("Shivers (Recorded at the Centre Pompidou, Paris)", "Shivers"),
      ).toEqual(["session"]);
      expect(variantMismatches("Love Story", "Love Story (Taylor’s Version)")).toEqual([
        "re-recording",
      ]);
      expect(variantMismatches("Billie Jean (1981 Home Demo)", "Billie Jean")).toEqual(["demo"]);
    });

    test("non-Latin markers match without word boundaries in the ASCII sense", () => {
      expect(variantMismatches("紅蓮華", "紅蓮華 (カラオケ)")).toEqual(["karaoke"]);
    });
  });

  test("the score is clamped to 0..1", () => {
    const t: MatchTarget = { title: "Abc", artists: ["Xyz"], durationMs: 200_000 };
    const r = score(
      t,
      track({
        title: "Qqq (Live Karaoke)",
        artists: [{ name: "Mmm" }],
        durationMs: 214_000,
        kind: "video",
      }),
    );
    expect(r.score).toBe(0);
  });
});

describe("rankCandidates", () => {
  test("drops rejected candidates, best first, ties keep input order", () => {
    const t: MatchTarget = { title: "Song", artists: ["A"], durationMs: 200_000 };
    const a = track({ id: "a", title: "Song", artists: [{ name: "A" }], durationMs: 200_000 });
    const b = track({ id: "b", title: "Song", artists: [{ name: "A" }], durationMs: 200_000 });
    const live = track({
      id: "live",
      title: "Song (Live)",
      artists: [{ name: "A" }],
      durationMs: 200_000,
    });
    const long = track({
      id: "long",
      title: "Song",
      artists: [{ name: "A" }],
      durationMs: 260_000,
    });
    expect(rankCandidates(t, [live, a, long, b]).map((s) => s.candidate.id)).toEqual([
      "a",
      "b",
      "live",
    ]);
  });
});

test("thresholds", () => {
  expect(THRESHOLDS).toEqual({ play: 0.72, flag: 0.55, merge: 0.85 });
});
