import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createLogger } from "../../../src/core/log.ts";
import { decodePng } from "../../../src/core/png.ts";
import { ArtService, dominantColor } from "../../../src/daemon/art.ts";
import { openDb } from "../../../src/db/index.ts";
import { getTracks, upsertScannedFile } from "../../../src/db/repo/library.ts";
import { upsertLink } from "../../../src/db/repo/links.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";

type Rgb = [number, number, number];

const RED: Rgb = [220, 30, 30];
const GREEN: Rgb = [30, 200, 40];
const BLUE: Rgb = [30, 40, 220];
const ART_URL = "https://example.com/cover.png";
const FFMPEG = Bun.which("ffmpeg");

/** A PNG of `w`×`h` pixels, `fill(x, y)` coloured: just enough encoder to make distinguishable test covers. */
function png(w: number, h: number, fill: (x: number, y: number) => Rgb): Uint8Array {
  const raw = new Uint8Array(h * (w * 3 + 1));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) raw.set(fill(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (kind: string, data: Uint8Array) => {
    const out = new Uint8Array(data.length + 12);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(kind), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

const solid = (rgb: Rgb, w = 64, h = 64) => png(w, h, () => rgb);

function contrastWithWhite(hex: string): number {
  const lin = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 1.05 / (0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2] + 0.05);
}

/** Which of red, green, blue the colour leans to. */
function hue(hex: string): "red" | "green" | "blue" {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as Rgb;
  return r > g && r > b ? "red" : g > b ? "green" : "blue";
}

let db: Database;
let dir: string;
let artDir: string;
let musicDir: string;
let warnings: string[];
let now: number;

function addTrack(path: string, album = "Album"): number {
  return upsertScannedFile(
    db,
    {
      path,
      size: 1,
      mtimeMs: 0,
      quickHash: path,
      format: "flac",
      bitrate: null,
      durationMs: 1000,
      title: path,
      artists: ["Artist"],
      album,
      albumArtist: "Artist",
      year: null,
      trackNo: null,
      discNo: null,
      isrc: null,
      rgTrackGain: null,
    },
    0,
  );
}

function setArtUrl(trackId: number, url: string) {
  db.run("UPDATE albums SET art_url = ? WHERE id = ?", [url, getTracks(db, [trackId])[0]!.albumId]);
}

/** Fetch serving `body()` for every URL, counting calls. */
function fakeFetch(body: () => Promise<Response> | Response) {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    return body();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

function service(o: { fetch?: typeof fetch; ffmpeg?: string | null } = {}) {
  return new ArtService({
    db,
    log: createLogger({
      sinks: [
        {
          write: (l) => void (JSON.parse(l).level === "warn" && warnings.push(l)),
        },
      ],
    }),
    artDir,
    ffmpeg: async () => (o.ffmpeg === undefined ? FFMPEG : o.ffmpeg),
    now: () => now,
    ...(o.fetch ? { fetch: o.fetch } : {}),
  });
}

/** An audio file at `path` with `cover` as its attached picture. */
async function flacWithCover(path: string, cover: Uint8Array) {
  const coverPath = join(dir, `embed-${crypto.randomUUID()}.png`);
  writeFileSync(coverPath, cover);
  const proc = Bun.spawn(
    [
      FFMPEG!,
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=8000:cl=mono",
      "-i",
      coverPath,
      "-t",
      "0.1",
      "-map",
      "0:a",
      "-map",
      "1:v",
      "-c:a",
      "flac",
      "-c:v",
      "copy",
      "-disposition:v",
      "attached_pic",
      path,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  expect(await proc.exited).toBe(0);
}

beforeEach(() => {
  db = openDb(":memory:", { log: createLogger({ sinks: [] }) });
  dir = mkdtempSync(join(tmpdir(), "wv-artsvc-"));
  artDir = join(dir, "art");
  musicDir = join(dir, "music");
  mkdirSync(musicDir);
  warnings = [];
  now = 1_800_000_000_000;
});

describe("ArtService", () => {
  test("the palette comes with the art, from the cache too; a file from before it existed gets one", async () => {
    const id = addTrack(join(musicDir, "a.flac"));
    setArtUrl(id, ART_URL);
    const f = fakeFetch(() => new Response(solid([30, 60, 200])));
    const art = service({ fetch: f.fetch });
    const box = { trackId: id, width: 32, height: 32 };
    const v = (await art.get(box))!;
    expect(v.palette!.hue).toBeWithin(220, 240);
    expect(v.palette!.sat).toBe(0.6);
    expect(v.palette!.accentSat).toBeWithin(0.45, 0.81);
    expect(await service({ fetch: f.fetch }).get(box)).toEqual(v);

    // What 0.1.2 left in the cache: the same file with only the dominant colour in its text chunk.
    const png = readFileSync(v.path);
    const rest = png.subarray(33 + 12 + png.readUInt32BE(33));
    const text = Buffer.from(`tEXtwv-color\0${v.color}`);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(text.length - 4);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(Bun.hash.crc32(text));
    writeFileSync(v.path, Buffer.concat([png.subarray(0, 33), head, text, crc, rest]));
    rmSync(join(artDir, `${new Bun.CryptoHasher("sha1").update(ART_URL).digest("hex")}.png`));
    const again = (await service({ fetch: f.fetch }).get(box))!;
    expect(again.color).toBe(v.color);
    expect(again.palette!.hue).toBeCloseTo(v.palette!.hue, 0);
    expect(readFileSync(v.path).includes(`${v.color} ${again.palette!.hue}`)).toBe(true);
    expect(f.calls).toHaveLength(1);
  });

  test("album art URL: resized inside the box, never enlarged, with a readable dominant colour", async () => {
    const id = addTrack(join(musicDir, "a.flac"));
    setArtUrl(id, ART_URL);
    const f = fakeFetch(() => new Response(solid(RED, 100, 50)));
    const art = service({ fetch: f.fetch });

    const v = (await art.get({ trackId: id, width: 40, height: 40 }))!;
    expect(v).toMatchObject({ trackId: id, width: 40, height: 20 });
    expect(v.path.startsWith(artDir)).toBe(true);
    const img = decodePng(new Uint8Array(readFileSync(v.path)));
    expect([img.width, img.height]).toEqual([40, 20]);
    expect(hue(v.color)).toBe("red");
    expect(contrastWithWhite(v.color)).toBeGreaterThanOrEqual(4.5);

    const big = (await art.get({ trackId: id, width: 400, height: 400 }))!;
    expect([big.width, big.height]).toEqual([100, 50]);
    expect(f.calls).toEqual([ART_URL]);
  });

  test("a cached render is served without fetching or decoding the source again", async () => {
    const id = addTrack(join(musicDir, "a.flac"));
    setArtUrl(id, ART_URL);
    const first = await service({
      fetch: fakeFetch(() => new Response(solid(RED))).fetch,
    }).get({
      trackId: id,
      width: 32,
      height: 32,
    });
    // Without the downloaded original and with the network down, only the cached render can answer.
    for (const name of readdirSync(artDir))
      if (!name.includes("-32x32")) rmSync(join(artDir, name));
    const f = fakeFetch(() => {
      throw new Error("offline");
    });
    const again = await service({ fetch: f.fetch }).get({
      trackId: id,
      width: 32,
      height: 32,
    });
    expect(again).toEqual(first);
    expect(f.calls).toEqual([]);
  });

  test("concurrent requests share one fetch and one render", async () => {
    const a = addTrack(join(musicDir, "a.flac"));
    const b = addTrack(join(musicDir, "b.flac"));
    setArtUrl(a, ART_URL);
    const gate = Promise.withResolvers<void>();
    const f = fakeFetch(async () => {
      await gate.promise;
      return new Response(solid(BLUE));
    });
    const art = service({ fetch: f.fetch });
    const all = [a, a, b, b].map((trackId) => art.get({ trackId, width: 24, height: 24 }));
    gate.resolve();
    const views = await Promise.all(all);
    expect(f.calls.length).toBe(1);
    expect(new Set(views.map((v) => v!.path)).size).toBe(1);
    expect(readdirSync(artDir).filter((n) => n.endsWith(".png")).length).toBe(2); // original + one render
  });

  test("a failed fetch falls back to the folder image and isn't retried for a while", async () => {
    const id = addTrack(join(musicDir, "a.flac"));
    setArtUrl(id, ART_URL);
    writeFileSync(join(musicDir, "Folder.PNG"), solid(BLUE));
    writeFileSync(join(musicDir, "front.png"), solid(GREEN));
    const f = fakeFetch(() => new Response("nope", { status: 503 }));
    const art = service({ fetch: f.fetch, ffmpeg: null });

    const v = (await art.get({ trackId: id, width: 16, height: 16 }))!;
    expect(hue(v.color)).toBe("blue");
    expect(warnings.length).toBe(1);
    expect(f.calls.length).toBe(1);

    now += 60_000;
    expect(await art.get({ trackId: id, width: 16, height: 16 })).toEqual(v);
    expect(f.calls.length).toBe(1);

    now += 10 * 60_000;
    await art.get({ trackId: id, width: 16, height: 16 });
    expect(f.calls.length).toBe(2);
  });

  test("an undecodable download falls through like a network failure", async () => {
    const id = addTrack(join(musicDir, "a.flac"));
    setArtUrl(id, ART_URL);
    writeFileSync(join(musicDir, "cover.jpg"), solid(GREEN));
    // PNG magic, garbage after it: cachedArt accepts it, Bun.Image can't decode it.
    const bad = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const art = service({
      fetch: fakeFetch(() => new Response(bad)).fetch,
      ffmpeg: null,
    });
    const v = (await art.get({ trackId: id, width: 16, height: 16 }))!;
    expect(hue(v.color)).toBe("green");
    expect(warnings.length).toBe(1);
  });

  test.skipIf(!FFMPEG)("embedded cover beats the folder image and follows a retag", async () => {
    const file = join(musicDir, "a.flac");
    await flacWithCover(file, solid(GREEN));
    writeFileSync(join(musicDir, "cover.png"), solid(BLUE));
    const id = addTrack(file);
    const art = service();

    expect(hue((await art.get({ trackId: id, width: 16, height: 16 }))!.color)).toBe("green");

    await flacWithCover(file, solid(RED, 80, 80));
    utimesSync(file, new Date(now + 5000), new Date(now + 5000));
    expect(hue((await art.get({ trackId: id, width: 16, height: 16 }))!.color)).toBe("red");
  });

  test.skipIf(!FFMPEG)("without ffmpeg the embedded cover is skipped", async () => {
    const file = join(musicDir, "a.flac");
    await flacWithCover(file, solid(GREEN));
    writeFileSync(join(musicDir, "cover.png"), solid(BLUE));
    const v = await service({ ffmpeg: null }).get({
      trackId: addTrack(file),
      width: 8,
      height: 8,
    });
    expect(hue(v!.color)).toBe("blue");
    expect(warnings).toEqual([]);
  });

  test("a track without album or file art uses its YouTube video's thumbnail, last", async () => {
    const f = fakeFetch(() => new Response(solid(GREEN, 320, 180)));
    const art = service({ fetch: f.fetch, ffmpeg: null });
    const id = addTrack(join(musicDir, "upload.flac"));
    const link = {
      trackId: id,
      provider: "ytmusic",
      externalId: "vid00000001",
      kind: "video",
      method: "exact",
      confidence: 1,
    } as const;
    upsertLink(db, link, 0);
    const v = await art.get({ trackId: id, width: 160, height: 160 });
    expect(f.calls).toEqual(["https://i.ytimg.com/vi/vid00000001/mqdefault.jpg"]);
    expect(v).toMatchObject({ width: 160, height: 90 });
    // A cover next to the file wins over the thumbnail.
    writeFileSync(join(musicDir, "cover.png"), solid(BLUE));
    expect(hue((await art.get({ trackId: id, width: 160, height: 160 }))!.color)).toBe("blue");
  });

  test("a track with no source has no art; an unknown track is NOT_FOUND", async () => {
    const id = addTrack(join(musicDir, "missing.flac"));
    const art = service({ ffmpeg: null });
    expect(await art.get({ trackId: id, width: 8, height: 8 })).toBeNull();
    expect(warnings).toEqual([]);
    await expect(art.get({ trackId: 9999, width: 8, height: 8 })).rejects.toMatchObject({
      code: RpcCode.NOT_FOUND,
    });
  });
});

describe("dominantColor", () => {
  const image = (w: number, h: number, fill: (x: number, y: number) => [...Rgb, number]) => {
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(fill(x, y), (y * w + x) * 4);
    return { width: w, height: h, data };
  };

  test("a vivid accent wins over a larger grey area, darkened for white text", () => {
    const c = dominantColor(
      image(16, 16, (x) => (x < 4 ? [255, 140, 0, 255] : [128, 128, 128, 255])),
    );
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(c.slice(i, i + 2), 16)) as Rgb;
    expect(r).toBeGreaterThan(g);
    expect(g).toBeGreaterThan(b);
    expect(contrastWithWhite(c)).toBeGreaterThanOrEqual(4.5);
  });

  test("bright and grey images still give a colour white text reads on", () => {
    for (const px of [
      [255, 255, 255, 255],
      [250, 250, 120, 255],
      [0, 0, 0, 0],
    ] as const) {
      const c = dominantColor(image(4, 4, () => [...px]));
      expect(c).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrastWithWhite(c)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
