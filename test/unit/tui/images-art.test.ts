import { afterEach, describe, expect, test } from "bun:test";
import type { RGBA } from "@opentui/core";
import type { RpcClient } from "../../../src/ipc/client.ts";
import type { ArtView, TrackInfo } from "../../../src/ipc/protocol.ts";
import { Canvas, type Surface } from "../../../src/tui/components/canvas.ts";
import { fitArt } from "../../../src/tui/images/art.ts";
import { HALF_BLOCK, halfblockCells } from "../../../src/tui/images/halfblock.ts";
import { idColor, placeholderRow } from "../../../src/tui/images/kitty.ts";
import type { ImageCaps } from "../../../src/tui/images/types.ts";
import { builtinTheme } from "../../../src/tui/theme/themes.ts";
import { type Harness, storeWithFake } from "./helpers.tsx";

describe("fitArt", () => {
  const cell = { width: 8, height: 16 };
  const slot = { x: 10, y: 3, w: 16, h: 8 };

  test("a square image fills a square-pixel slot", () => {
    expect(fitArt(slot, cell, 64, 64)).toEqual({
      x: 10,
      y: 3,
      w: 16,
      h: 8,
      pw: 128,
      ph: 128,
    });
  });

  test("a wide image keeps its aspect and is centred vertically", () => {
    expect(fitArt(slot, cell, 200, 100)).toEqual({
      x: 10,
      y: 5,
      w: 16,
      h: 4,
      pw: 128,
      ph: 64,
    });
  });

  test("a tall image keeps its aspect and is centred horizontally", () => {
    expect(fitArt(slot, cell, 100, 200)).toEqual({
      x: 14,
      y: 3,
      w: 8,
      h: 8,
      pw: 64,
      ph: 128,
    });
  });

  test("other cell shapes change the cell box, not the pixel aspect", () => {
    const f = fitArt(slot, { width: 10, height: 20 }, 300, 300);
    expect(f.pw).toBe(f.ph);
    expect(f).toMatchObject({ x: 10, w: 16, h: 8, pw: 160 });
  });
});

describe("halfblockCells", () => {
  test("top pixel → fg, bottom → bg, composited over the background", () => {
    // 2×2: column 0 opaque red over transparent; column 1 half-transparent white over opaque blue.
    const data = new Uint8Array([
      255, 0, 0, 255, /**/ 255, 255, 255, 128, 9, 9, 9, 0, /*    */ 0, 0, 255, 255,
    ]);
    const cells = halfblockCells({ width: 2, height: 2, data }, "#102030");
    expect(cells.cols).toBe(2);
    expect(cells.rows).toBe(1);
    const a = 128 / 255;
    const mix = (v: number, b: number) => Math.round(v * a + b * (1 - a));
    expect([...cells.rgb]).toEqual([
      255,
      0,
      0,
      0x10,
      0x20,
      0x30,
      mix(255, 0x10),
      mix(255, 0x20),
      mix(255, 0x30),
      0,
      0,
      255,
    ]);
  });
});

/** A surface that records text draws (placeholders, half-blocks, the initials). */
function recordingCanvas(W = 60, H = 30) {
  const texts: { text: string; x: number; y: number; fg: RGBA }[] = [];
  const surface: Surface = {
    drawText: (text: string, x: number, y: number, fg: RGBA) => void texts.push({ text, x, y, fg }),
    fillRect: () => {},
    drawImage: () => true,
  };
  return { c: new Canvas(surface, builtinTheme("wave"), W, H), texts };
}

const hex = (c: RGBA) =>
  `#${c
    .toInts()
    .slice(0, 3)
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;

const caps = (protocol: ImageCaps["protocol"]): ImageCaps => ({
  protocol,
  tmux: false,
  detail: "",
  cell: { width: 8, height: 16 },
});

describe("ArtManager", () => {
  let h: Harness;
  afterEach(() => h.close());

  const slot = { x: 2, y: 2, w: 16, h: 8 };

  /** Draw `track`'s art; returns what the fallback got (undefined: art drawn) and the text draws. */
  function draw(track: TrackInfo) {
    const { c, texts } = recordingCanvas();
    let fallback: `#${string}` | null | undefined;
    h.store.art.draw(c, slot, track, (color) => (fallback = color));
    h.store.art.finish(c);
    return { fallback, texts };
  }

  test("kitty: placeholders in the fitted box, fg = image id, once the art is loaded", async () => {
    h = await storeWithFake({ deps: { images: caps("kitty") } });
    const t = h.fake.state.lib.tracks[0]!;
    expect(draw(t).fallback).toBeNull(); // asking
    await h.store.art.settled();
    expect(draw(t).fallback).toBe("#8c6a5a"); // loading: the art's colour
    await h.store.art.settled();
    const { fallback, texts } = draw(t);
    expect(fallback).toBeUndefined();
    // The fake's 64 px art in a 128×128 px slot: scaled up to fill all 16×8 cells.
    expect(texts.map((x) => [x.x, x.y])).toEqual(Array.from({ length: 8 }, (_, r) => [2, 2 + r]));
    texts.forEach((x, r) => expect(x.text).toBe(placeholderRow(r, 16)));
    const fg = hex(texts[0]!.fg);
    expect(fg).not.toBe("#000000");
    for (const x of texts) expect(hex(x.fg)).toBe(fg);
    expect<string>(idColor(Number.parseInt(fg.slice(1), 16))).toBe(fg);
    const asked = h.fake.calls.filter((c) => c.method === "art.get");
    expect(asked.map((c) => c.params)).toEqual([{ trackId: t.id, width: 128, height: 128 }]);
  });

  test("halfblock: ▀ cells over the fitted box", async () => {
    h = await storeWithFake({ deps: { images: caps("halfblock") } });
    const t = h.fake.state.lib.tracks[0]!;
    draw(t);
    await h.store.art.settled();
    draw(t);
    await h.store.art.settled();
    const { fallback, texts } = draw(t);
    expect(fallback).toBeUndefined();
    expect(texts).toHaveLength(16 * 8);
    expect(texts.every((x) => x.text === HALF_BLOCK)).toBe(true);
  });

  test("an answer for the previous track never shows", async () => {
    const held = new Map<number, PromiseWithResolvers<ArtView | null>>();
    h = await storeWithFake({
      deps: { images: caps("kitty") },
      client: (client: RpcClient) => ({
        subscribe: client.subscribe.bind(client),
        call: ((method: string, params: { trackId: number }) => {
          if (method !== "art.get")
            return (client.call as (m: string, p: unknown) => unknown)(method, params);
          const d = Promise.withResolvers<ArtView | null>();
          held.set(params.trackId, d);
          return d.promise;
        }) as RpcClient["call"],
      }),
    });
    const [a, b] = h.fake.state.lib.tracks;
    const real = await h.client.call("art.get", {
      trackId: a!.id,
      width: 128,
      height: 128,
    });
    draw(a!);
    draw(b!);
    held.get(b!.id)!.resolve(null);
    await Promise.resolve();
    // A's answer arrives last, with real art.
    held.get(a!.id)!.resolve({ ...real!, color: "#123456" });
    await h.store.art.settled();
    for (let i = 0; i < 3; i++) {
      const { fallback, texts } = draw(b!);
      expect(fallback).toBeNull();
      expect(texts).toHaveLength(0);
      await h.store.art.settled();
    }
  });

  test("images off: the block in the album colour, and wvd is never asked", async () => {
    h = await storeWithFake();
    const t = h.fake.state.lib.tracks[0]!;
    expect(draw(t).fallback).toBeNull();
    await h.store.art.settled();
    expect(h.fake.calls.some((c) => c.method === "art.get")).toBe(false);
  });
});
