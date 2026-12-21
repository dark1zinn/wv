import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cachedArt, evictArt, largeArtUrl } from "../../../src/core/art.ts";

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const URL_A = "https://example.com/art/a.jpg";
const SHA1_A = new Bun.CryptoHasher("sha1").update(URL_A).digest("hex");

const tmpArtDir = () => join(mkdtempSync(join(tmpdir(), "wv-art-")), "art");

/** Fake fetch that answers every URL with `respond()` and counts calls. */
function fakeFetch(respond: () => Response) {
  let calls = 0;
  const fetch = (async () => {
    calls++;
    return respond();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

describe("largeArtUrl", () => {
  test("asks Google's image CDN for a large size and leaves other URLs alone", () => {
    expect(largeArtUrl("https://yt3.googleusercontent.com/abc=w120-h120-l90-rj")).toBe(
      "https://yt3.googleusercontent.com/abc=w1200-h1200-l90-rj",
    );
    expect(largeArtUrl("https://lh3.googleusercontent.com/abc=w60-h60", 640)).toBe(
      "https://lh3.googleusercontent.com/abc=w640-h640",
    );
    expect(largeArtUrl("https://i.scdn.co/image/ab67616d0000b273abc")).toBe(
      "https://i.scdn.co/image/ab67616d0000b273abc",
    );
    expect(largeArtUrl("https://evil.example/x.googleusercontent.com=w1-h1")).toBe(
      "https://evil.example/x.googleusercontent.com=w1-h1",
    );
  });
});

describe("cachedArt", () => {
  test("miss downloads to <sha1(url)>.jpg, then hits the cache", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(() => new Response(JPEG, { headers: { "content-type": "image/jpeg" } }));
    const path = await cachedArt(URL_A, { artDir, fetch: f.fetch });
    expect(path).toBe(join(artDir, `${SHA1_A}.jpg`));
    expect(new Uint8Array(readFileSync(path))).toEqual(JPEG);
    expect(await cachedArt(URL_A, { artDir, fetch: f.fetch })).toBe(path);
    expect(f.calls()).toBe(1);
  });

  test("extension follows the magic bytes, not the content type", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(() => new Response(PNG, { headers: { "content-type": "image/jpeg" } }));
    expect(basename(await cachedArt(URL_A, { artDir, fetch: f.fetch }))).toBe(`${SHA1_A}.png`);
  });

  test("concurrent requests for one URL share a download", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(() => new Response(JPEG));
    const [a, b] = await Promise.all([
      cachedArt(URL_A, { artDir, fetch: f.fetch }),
      cachedArt(URL_A, { artDir, fetch: f.fetch }),
    ]);
    expect(a).toBe(b);
    expect(f.calls()).toBe(1);
  });

  test("rejects non-image content", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(
      () =>
        new Response("<html>nope</html>", {
          headers: { "content-type": "image/jpeg" },
        }),
    );
    await expect(cachedArt(URL_A, { artDir, fetch: f.fetch })).rejects.toThrow("not a JPEG or PNG");
  });

  test("rejects HTTP errors", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(() => new Response("gone", { status: 404 }));
    await expect(cachedArt(URL_A, { artDir, fetch: f.fetch })).rejects.toThrow("HTTP 404");
  });

  test("rejects bodies above maxBytes, declared or streamed", async () => {
    const artDir = tmpArtDir();
    const declared = fakeFetch(
      () =>
        new Response(JPEG, {
          headers: { "content-length": String(JPEG.length) },
        }),
    );
    await expect(cachedArt(URL_A, { artDir, fetch: declared.fetch, maxBytes: 4 })).rejects.toThrow(
      "too large",
    );
    const undeclared = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(JPEG);
              c.enqueue(JPEG);
              c.close();
            },
          }),
        ),
    );
    await expect(
      cachedArt(URL_A, {
        artDir,
        fetch: undeclared.fetch,
        maxBytes: JPEG.length + 1,
      }),
    ).rejects.toThrow("larger than");
  });

  test("a body that fails midway leaves no file behind", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(JPEG);
              c.error(new Error("connection reset"));
            },
          }),
        ),
    );
    await expect(cachedArt(URL_A, { artDir, fetch: f.fetch })).rejects.toThrow("connection reset");
    expect(existsSync(artDir) ? readdirSync(artDir) : []).toEqual([]);
  });
});

describe("evictArt", () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;

  /** A `size`-byte file in `dir`, last used `ago` ms before NOW. */
  function file(dir: string, name: string, size: number, ago: number) {
    const path = join(dir, name);
    writeFileSync(path, new Uint8Array(size));
    const at = new Date(NOW - ago);
    utimesSync(path, at, at);
  }

  test("drops least recently used files down to the limit, sparing recent and in-flight ones", async () => {
    const artDir = tmpArtDir();
    mkdirSync(artDir);
    file(artDir, "old.png", 100, 60 * MIN);
    file(artDir, "older.jpg", 100, 90 * MIN);
    file(artDir, "used.png", 100, 5 * MIN);
    file(artDir, "now.png", 100, 10_000);
    file(artDir, "x.png.1-a.tmp", 100, 10_000);
    file(artDir, "crashed.png.1-b.tmp", 100, 120 * MIN);

    const r = await evictArt(artDir, { maxBytes: 50, now: NOW });
    expect(readdirSync(artDir).sort()).toEqual(["now.png", "x.png.1-a.tmp"]);
    expect(r).toEqual({ removed: 4, bytes: 200 });
  });

  test("a cache under the limit is left alone; a missing one is empty", async () => {
    const artDir = tmpArtDir();
    mkdirSync(artDir);
    file(artDir, "a.png", 100, 600 * MIN);
    expect(await evictArt(artDir, { maxBytes: 100, now: NOW })).toEqual({
      removed: 0,
      bytes: 100,
    });
    expect(readdirSync(artDir)).toEqual(["a.png"]);
    expect(await evictArt(join(artDir, "nope"), { now: NOW })).toEqual({
      removed: 0,
      bytes: 0,
    });
  });

  test("a cache hit counts as a use", async () => {
    const artDir = tmpArtDir();
    const f = fakeFetch(() => new Response(JPEG));
    const path = await cachedArt(URL_A, { artDir, fetch: f.fetch });
    utimesSync(path, new Date(0), new Date(0));
    await cachedArt(URL_A, { artDir, fetch: f.fetch });
    expect(statSync(path).mtimeMs).toBeGreaterThan(Date.now() - MIN);
  });
});
