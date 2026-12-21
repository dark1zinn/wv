import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  freePath,
  moveAtomic,
  type PathFields,
  renderTemplate,
} from "../../../src/core/library-path.ts";

const DEFAULT = "{album_artist}/{album} ({year})/{track:02} - {title}";
const F: PathFields = {
  title: "Bohemian Rhapsody",
  artist: "Queen",
  albumArtist: "Queen",
  album: "A Night at the Opera",
  year: 1975,
  track: 11,
  disc: 1,
};

describe("renderTemplate", () => {
  test("default template", () => {
    expect(renderTemplate(DEFAULT, F, "opus")).toBe(
      "Queen/A Night at the Opera (1975)/11 - Bohemian Rhapsody.opus",
    );
    expect(renderTemplate("{disc}-{track:03} {artist} - {title}", { ...F, track: 7 }, "mp3")).toBe(
      "1-007 Queen - Bohemian Rhapsody.mp3",
    );
  });

  test("missing year/track drop their brackets and dangling separators", () => {
    const f = { ...F, year: null, track: null };
    expect(renderTemplate(DEFAULT, f, "m4a")).toBe(
      "Queen/A Night at the Opera/Bohemian Rhapsody.m4a",
    );
    expect(renderTemplate("{artist} - {year} - {title}", f, "opus")).toBe(
      "Queen - Bohemian Rhapsody.opus",
    );
    expect(
      renderTemplate("{album} [{year}]/{disc}-{track:02}. {title}", { ...f, disc: null }, "opus"),
    ).toBe("A Night at the Opera/Bohemian Rhapsody.opus");
    // A directory level with nothing in it is skipped rather than rendered as "".
    expect(renderTemplate("{artist}/{year}/{title}", f, "opus")).toBe(
      "Queen/Bohemian Rhapsody.opus",
    );
  });

  test("empty values fall back", () => {
    const f = { ...F, album: "", albumArtist: "  ", artist: "", title: "..." };
    expect(renderTemplate(DEFAULT, f, "opus")).toBe(
      "Unknown Artist/Unknown Album (1975)/11 - Unknown Title.opus",
    );
  });

  test("values can't add path components or reserved characters", () => {
    const f = {
      ...F,
      albumArtist: "AC/DC",
      album: '..\\Who: "Made" Who?*<>|',
      title: "  .hidden \t\n title.. ",
    };
    expect(renderTemplate(DEFAULT, f, "opus")).toBe(
      "AC_DC/_Who_ _Made_ Who_____ (1975)/11 - hidden title.opus",
    );
    expect(renderTemplate("{title}", { ...F, title: "a\0b" }, "opus")).toBe("a b.opus");
  });

  test("components are capped at 200 UTF-8 bytes without splitting a code point", () => {
    const long = "é".repeat(150); // 300 bytes
    const rel = renderTemplate(
      "{album}/{title}",
      { ...F, album: long, title: `x${"🎵".repeat(60)}` },
      "opus",
    );
    const [dir, file] = rel.split("/") as [string, string];
    expect(dir).toBe("é".repeat(100));
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(200);
    expect(file).toBe(`x${"🎵".repeat(48)}.opus`); // 1 + 48·4 + 5 = 198; one more emoji would make 202
    expect(file.includes("\uFFFD")).toBe(false);
  });

  test("templates escaping the root or with unknown placeholders are rejected", () => {
    expect(() => renderTemplate("/abs/{title}", F, "opus")).toThrow();
    expect(() => renderTemplate("{artist}/../{title}", F, "opus")).toThrow();
    expect(() => renderTemplate("../{title}", F, "opus")).toThrow();
    expect(() => renderTemplate("{genre}/{title}", F, "opus")).toThrow(/unknown placeholder/);
    expect(() => renderTemplate("{track:2} {title}", F, "opus")).toThrow(/unknown placeholder/);
  });
});

describe("freePath", () => {
  test("returns rel when free, else the first free numbered sibling", () => {
    const taken = new Set(["/lib/A/x.opus", "/lib/A/x (2).opus"]);
    const exists = (p: string) => taken.has(p);
    expect(freePath("/lib", "A/y.opus", exists)).toBe("A/y.opus");
    expect(freePath("/lib", "A/x.opus", exists)).toBe("A/x (3).opus");
    expect(freePath("/lib", "x.opus", () => false)).toBe("x.opus");
    expect(freePath("/lib", "x.opus", (p) => p === "/lib/x.opus")).toBe("x (2).opus");
  });

  test("the suffix still fits the 200-byte cap", () => {
    const stem = "a".repeat(195);
    const rel = freePath("/lib", `${stem}.opus`, (p) => p === `/lib/${stem}.opus`);
    expect(Buffer.byteLength(rel)).toBeLessThanOrEqual(200);
    expect(rel.endsWith(" (2).opus")).toBe(true);
  });
});

describe("moveAtomic", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "wv-libpath-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const exdev = () => Object.assign(new Error("cross-device link"), { code: "EXDEV" });

  test("renames into freshly created parent directories", async () => {
    const src = join(root, "src.opus");
    writeFileSync(src, "audio");
    const dest = join(root, "lib/Queen/Album/01 - T.opus");
    await moveAtomic(src, dest);
    expect(readFileSync(dest, "utf8")).toBe("audio");
    expect(existsSync(src)).toBe(false);
  });

  test("EXDEV: copies via a temp file in dest's directory, then renames", async () => {
    const src = join(root, "src.opus");
    writeFileSync(src, "audio bytes");
    const dest = join(root, "lib/A/t.opus");
    const calls: [string, string][] = [];
    await moveAtomic(src, dest, {
      rename: async (a, b) => {
        calls.push([a, b]);
        if (a === src) throw exdev();
        await rename(a, b);
      },
    });
    expect(readFileSync(dest, "utf8")).toBe("audio bytes");
    expect(existsSync(src)).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[0].startsWith(join(root, "lib/A/."))).toBe(true);
    expect(readdirSync(join(root, "lib/A"))).toEqual(["t.opus"]);
  });

  test("EXDEV with a failing final rename leaves no dest and no temp file, and keeps src", async () => {
    const src = join(root, "src.opus");
    writeFileSync(src, "audio");
    const dest = join(root, "lib/t.opus");
    const err = await moveAtomic(src, dest, {
      rename: async (a) => {
        throw a === src ? exdev() : Object.assign(new Error("no space"), { code: "ENOSPC" });
      },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "ENOSPC" });
    expect(readdirSync(join(root, "lib"))).toEqual([]);
    expect(readFileSync(src, "utf8")).toBe("audio");
  });

  test("other rename errors propagate without copying", async () => {
    const src = join(root, "missing.opus");
    await expect(moveAtomic(src, join(root, "lib/t.opus"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(readdirSync(join(root, "lib"))).toEqual([]);
  });
});
