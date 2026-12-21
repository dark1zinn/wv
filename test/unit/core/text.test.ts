import { describe, expect, test } from "bun:test";
import { jaroWinkler, ratio, tokenSetRatio } from "../../../src/core/text/fuzzy.ts";
import {
  normArtist,
  normalize,
  normTitle,
  splitArtists,
} from "../../../src/core/text/normalize.ts";

describe("normalize", () => {
  test("folds case, width, diacritics and punctuation", () => {
    expect(normalize("  Beyoncé — Crazy   in Love!! ")).toBe("beyonce crazy in love");
    expect(normalize("Ｆｕｌｌｗｉｄｔｈ")).toBe("fullwidth");
    expect(normalize("Motörhead / Straße")).toBe("motorhead strasse");
    expect(normalize("Don’t Stop")).toBe("dont stop");
    expect(normalize("Sigur Rós")).toBe(normalize("sigur ros"));
  });

  test("keeps non-Latin scripts", () => {
    expect(normalize("東京事変 - 群青日和")).toBe("東京事変 群青日和");
    expect(normalize("Кино — Группа крови")).toBe("кино группа крови");
    expect(normalize("ガガガ")).toBe("ガガガ");
    expect(normalize("방탄소년단")).toBe("방탄소년단");
  });

  test("normTitle strips bracketed noise and remaster suffixes", () => {
    expect(normTitle("Bad Guy (Official Music Video)")).toBe("bad guy");
    expect(normTitle("Bad Guy [Official Video] (HD)")).toBe("bad guy");
    expect(normTitle("Hello (Lyric Video)")).toBe("hello");
    expect(normTitle("Hey Jude - Remastered 2015")).toBe("hey jude");
    expect(normTitle("Hey Jude - 2009 Remaster")).toBe("hey jude");
    expect(normTitle("Something [Remastered 2011]")).toBe("something");
    expect(normTitle("Get Lucky (feat. Pharrell Williams)")).toBe("get lucky");
    expect(normTitle("Song (Explicit) (Visualizer)")).toBe("song");
  });

  test("normTitle keeps meaningful brackets", () => {
    expect(normTitle("Song (Live at Wembley)")).toBe("song live at wembley");
    expect(normTitle("Song (Remix)")).toBe("song remix");
    expect(normTitle("(Official Video)")).toBe("official video");
  });

  test("normArtist matches across spellings", () => {
    expect(normArtist("Björk")).toBe(normArtist("BJORK"));
  });
});

describe("splitArtists", () => {
  test("splits credits and keeps display casing", () => {
    expect(splitArtists("Daft Punk feat. Pharrell Williams")).toEqual([
      "Daft Punk",
      "Pharrell Williams",
    ]);
    expect(splitArtists("A ft. B & C, D; E")).toEqual(["A", "B", "C", "D", "E"]);
    expect(splitArtists("A Featuring B")).toEqual(["A", "B"]);
    expect(splitArtists("A with B")).toEqual(["A", "B"]);
    expect(splitArtists("Skrillex x Diplo")).toEqual(["Skrillex", "Diplo"]);
    expect(splitArtists("A (feat. B)")).toEqual(["A", "B"]);
  });

  test("does not split inside names", () => {
    expect(splitArtists("Within Temptation")).toEqual(["Within Temptation"]);
    expect(splitArtists("Daft Punk")).toEqual(["Daft Punk"]);
    expect(splitArtists("Lil Nas X")).toEqual(["Lil Nas X"]);
    expect(splitArtists("AC/DC")).toEqual(["AC/DC"]);
  });

  test("drops duplicates and empties, keeps non-Latin names", () => {
    expect(splitArtists("A & a,  ")).toEqual(["A"]);
    expect(splitArtists("宇多田ヒカル feat. 椎名林檎")).toEqual(["宇多田ヒカル", "椎名林檎"]);
  });
});

describe("fuzzy", () => {
  test("tokenSetRatio is symmetric and order-insensitive", () => {
    expect(tokenSetRatio("hello world", "World Hello")).toBe(1);
    expect(tokenSetRatio("fuzzy wuzzy was a bear", "wuzzy fuzzy was a bear")).toBe(1);
    const ab = tokenSetRatio("bohemian rhapsody queen", "queen bohemian rapsody");
    expect(ab).toBe(tokenSetRatio("queen bohemian rapsody", "bohemian rhapsody queen"));
    expect(ab).toBeGreaterThan(0.8);
    expect(ab).toBeLessThan(1);
  });

  test("tokenSetRatio treats a token subset as a full match and disjoint text as poor", () => {
    expect(tokenSetRatio("hello", "Hello (Remix)")).toBe(1);
    expect(tokenSetRatio("abc", "xyz")).toBe(0);
    expect(tokenSetRatio("", "xyz")).toBe(0);
  });

  test("ratio is the indel similarity", () => {
    expect(ratio("abc", "abc")).toBe(1);
    expect(ratio("abcd", "abce")).toBeCloseTo(0.75, 10);
    expect(ratio("", "a")).toBe(0);
  });

  test("jaroWinkler known values", () => {
    expect(jaroWinkler("MARTHA", "MARHTA")).toBeCloseTo(0.9611, 4);
    expect(jaroWinkler("DWAYNE", "DUANE")).toBeCloseTo(0.84, 4);
    expect(jaroWinkler("DIXON", "DICKSONX")).toBeCloseTo(0.8133, 4);
    expect(jaroWinkler("same", "same")).toBe(1);
    expect(jaroWinkler("abc", "xyz")).toBe(0);
    expect(jaroWinkler("MARTHA", "MARHTA")).toBe(jaroWinkler("MARHTA", "MARTHA"));
  });
});
