/* eslint-disable no-control-regex -- these match terminal escape sequences */
import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import type { RgbaImage } from "../../../src/core/png.ts";
import { DIACRITICS, PLACEHOLDER } from "../../../src/tui/images/diacritics.ts";
import {
  CHUNK,
  deleteSequence,
  idColor,
  KittyImages,
  MAX_IMAGES,
  placeholderRow,
  transmitChunks,
} from "../../../src/tui/images/kitty.ts";

/** A w×h image of pseudo-random bytes: zlib barely shrinks it, so it takes several chunks. */
function noise(w: number, h: number, seed = 1): RgbaImage {
  const data = new Uint8Array(w * h * 4);
  let s = seed;
  for (let i = 0; i < data.length; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    data[i] = s >>> 24;
  }
  return { width: w, height: h, data };
}

const flat = (w: number, h: number): RgbaImage => ({
  width: w,
  height: h,
  data: new Uint8Array(w * h * 4).fill(200),
});

/** Split `\x1b_G<keys>[;<payload>]\x1b\\` into its parts. */
function parse(seq: string): { keys: Record<string, string>; payload: string } {
  const m = /^\x1b_G([^;\x1b]*);?(.*)\x1b\\$/s.exec(seq);
  if (!m) throw new Error(`not a graphics command: ${JSON.stringify(seq.slice(0, 40))}`);
  return {
    keys: Object.fromEntries(m[1]!.split(",").map((kv) => kv.split("=") as [string, string])),
    payload: m[2]!,
  };
}

const unwrapTmux = (s: string) => {
  expect(s.startsWith("\x1bPtmux;")).toBe(true);
  expect(s.endsWith("\x1b\\")).toBe(true);
  return s.slice(7, -2).replaceAll("\x1b\x1b", "\x1b");
};

const decoder = new TextDecoder();

/** A write that records what it took and can refuse or throw per call. */
function recorder(answer: (bytes: Uint8Array, n: number) => boolean = () => true) {
  const taken: string[] = [];
  let n = 0;
  const write = (bytes: Uint8Array) => {
    const ok = answer(bytes, n++);
    if (ok) taken.push(decoder.decode(bytes));
    return ok;
  };
  /** Every graphics command written, in order. */
  const commands = () =>
    taken
      .join("")
      .split(/(?=\x1b_G)/)
      .filter(Boolean)
      .map(parse);
  return { write, taken, commands };
}

describe("transmitChunks", () => {
  test("payloads ≤ 4096, m=1 until the last, keys only on the first; the data round-trips", () => {
    const img = noise(64, 64);
    const seqs = transmitChunks(img, {
      id: 0x123456,
      cols: 16,
      rows: 8,
      tmux: false,
    });
    expect(seqs.length).toBeGreaterThan(3);
    const parts = seqs.map(parse);
    expect(parts[0]!.keys).toEqual({
      a: "T",
      U: "1",
      f: "32",
      o: "z",
      t: "d",
      s: "64",
      v: "64",
      i: String(0x123456),
      c: "16",
      r: "8",
      q: "2",
      m: "1",
    });
    parts.slice(1).forEach((p, k) =>
      expect(p.keys).toEqual({
        q: "2",
        m: k === parts.length - 2 ? "0" : "1",
      }),
    );
    for (const p of parts) expect(p.payload.length).toBeLessThanOrEqual(CHUNK);
    for (const p of parts.slice(0, -1)) expect(p.payload.length).toBe(CHUNK);
    const data = inflateSync(Buffer.from(parts.map((p) => p.payload).join(""), "base64"));
    expect(Buffer.compare(data, img.data)).toBe(0);
  });

  test("a small image is one chunk with m=0", () => {
    const seqs = transmitChunks(flat(4, 4), {
      id: 7,
      cols: 1,
      rows: 1,
      tmux: false,
    });
    expect(seqs).toHaveLength(1);
    expect(parse(seqs[0]!).keys.m).toBe("0");
  });

  test("in tmux every chunk is wrapped on its own", () => {
    const opts = { id: 9, cols: 4, rows: 2 };
    const img = noise(48, 48, 3);
    const plain = transmitChunks(img, { ...opts, tmux: false });
    const wrapped = transmitChunks(img, { ...opts, tmux: true });
    expect(wrapped).toHaveLength(plain.length);
    wrapped.forEach((w, i) => expect(unwrapTmux(w)).toBe(plain[i]!));
  });
});

describe("placeholders", () => {
  test("the diacritics table is kitty's 297 entries", () => {
    expect(DIACRITICS).toHaveLength(297);
    expect(DIACRITICS[0]).toBe(0x0305);
    expect(DIACRITICS[1]).toBe(0x030d);
    expect(DIACRITICS.at(-1)).toBe(0x1d244);
    expect(new Set(DIACRITICS).size).toBe(297);
    // Strictly increasing, as in kitty's list (UnicodeData order).
    for (let i = 1; i < DIACRITICS.length; i++)
      expect(DIACRITICS[i]!).toBeGreaterThan(DIACRITICS[i - 1]!);
  });

  test("a row is one cell per column: U+10EEEE, row diacritic, column diacritic", () => {
    const row = placeholderRow(2, 3);
    expect([...row].map((c) => c.codePointAt(0))).toEqual([
      PLACEHOLDER,
      DIACRITICS[2],
      DIACRITICS[0],
      PLACEHOLDER,
      DIACRITICS[2],
      DIACRITICS[1],
      PLACEHOLDER,
      DIACRITICS[2],
      DIACRITICS[2],
    ]);
    expect(Bun.stringWidth(row)).toBe(3);
  });

  test("the id is the 24-bit foreground colour", () => {
    expect(idColor(0x123456)).toBe("#123456");
    expect(idColor(1)).toBe("#000001");
    expect(idColor(0xffffff)).toBe("#ffffff");
  });
});

describe("KittyImages", () => {
  test("ids start at a random base, never 0, and wrap within 24 bits", () => {
    const k = new KittyImages({ tmux: false, random: () => 0.9999999999 });
    const a = k.use("a", 1, 1, flat(1, 1))!;
    const b = k.use("b", 1, 1, flat(1, 1))!;
    expect(a).toBe(0xffffff);
    expect(b).toBe(1);
    expect(k.use("a", 1, 1, flat(1, 1))).toBe(a);
  });

  test("the 65th image evicts the least recently used one with a=d,d=I", () => {
    const k = new KittyImages({ tmux: false, random: () => 0 });
    const out = recorder();
    for (let i = 0; i < MAX_IMAGES; i++) k.use(`img${i}`, 1, 1, flat(2, 2));
    expect(k.pump(out.write)).toBe(true);
    k.use("img0", 1, 1, flat(2, 2)); // now the most recent: img1 (id 2) is the oldest
    out.taken.length = 0;
    const id = k.use("new", 1, 1, flat(2, 2))!;
    expect(k.pump(out.write)).toBe(true);
    const cmds = out.commands();
    expect(cmds.map((c) => [c.keys.a, c.keys.i])).toEqual([
      ["d", "2"],
      ["T", String(id)],
    ]);
    expect(out.taken.join("")).toContain(deleteSequence(2, false));
    // The evicted image comes back under a new id and is transmitted again.
    const again = k.use("img1", 1, 1, flat(2, 2))!;
    expect(again).not.toBe(2);
    out.taken.length = 0;
    k.pump(out.write);
    // Bringing it back evicts the next oldest (img2, id 3).
    expect(out.commands().map((c) => [c.keys.a, c.keys.i])).toEqual([
      ["d", "3"],
      ["T", String(again)],
    ]);
  });

  test("an evicted image whose transmission never started is not sent at all", () => {
    const k = new KittyImages({ tmux: false, random: () => 0 });
    const out = recorder();
    for (let i = 0; i <= MAX_IMAGES; i++) k.use(`img${i}`, 1, 1, flat(2, 2));
    k.pump(out.write);
    const cmds = out.commands();
    expect(cmds.filter((c) => c.keys.a === "T" && c.keys.i === "1")).toHaveLength(0);
    expect(cmds.filter((c) => c.keys.a === "d")).toEqual([
      { keys: { a: "d", d: "I", i: "1", q: "2" }, payload: "" },
    ]);
    expect(cmds.filter((c) => c.keys.a === "T")).toHaveLength(MAX_IMAGES);
  });

  test("an image that moves is sent once and placed again for each size; only the last waiting one goes out", () => {
    const k = new KittyImages({ tmux: false, random: () => 0 });
    const out = recorder();
    const img = flat(2, 2);
    const id = k.use("cover", 36, 18, img, true);
    k.pump(out.write);
    for (const [cols, rows] of [
      [30, 15],
      [20, 10],
      [6, 3],
      [6, 3],
    ] as const)
      expect(k.use("cover", cols, rows, img, true)).toBe(id);
    k.pump(out.write);
    k.use("cover", 6, 3, img, true);
    k.pump(out.write);
    const [sent, ...placed] = out.commands();
    expect(sent!.keys).toMatchObject({ a: "T", U: "1", i: "1", p: "1", c: "36", r: "18" });
    expect(placed.map((c) => c.keys)).toEqual([
      { a: "p", U: "1", i: "1", p: "1", c: "6", r: "3", q: "2" },
    ]);
    // After Ctrl-L it is sent again at the size it has now.
    k.reset();
    k.use("cover", 6, 3, img, true);
    k.pump(out.write);
    expect(out.commands().at(-1)!.keys).toMatchObject({ a: "T", c: "6", r: "3" });
    k.drop("cover");
    k.pump(out.write);
    expect(out.commands().at(-1)!.keys).toEqual({ a: "d", d: "I", i: "1", q: "2" });
  });

  test("a refused write is retried on the next pump without loss or repetition", () => {
    const img = noise(64, 64);
    const expected = transmitChunks(img, {
      id: 1,
      cols: 4,
      rows: 4,
      tmux: false,
    }).join("");
    const k = new KittyImages({ tmux: false, random: () => 0 });
    // One chunk per write, and every other write refused.
    const out = recorder((b, n) => {
      if (b.length > 5000) throw new RangeError("beyond capacity");
      return n % 2 === 1;
    });
    k.use("a", 4, 4, img);
    let pumps = 1;
    while (!k.pump(out.write)) pumps++;
    expect(pumps).toBeGreaterThan(1);
    expect(out.taken.join("")).toBe(expected);
  });

  test("a write beyond the output's capacity is split; the bytes stay in order", () => {
    const img = noise(64, 64);
    const expected = transmitChunks(img, {
      id: 1,
      cols: 4,
      rows: 4,
      tmux: false,
    }).join("");
    const k = new KittyImages({ tmux: false, random: () => 0 });
    const out = recorder((bytes) => {
      if (bytes.length > 9000) throw new RangeError("beyond capacity");
      return true;
    });
    k.use("a", 4, 4, img);
    expect(k.pump(out.write)).toBe(true);
    expect(out.taken.join("")).toBe(expected);
    expect(Math.max(...out.taken.map((t) => t.length))).toBeLessThanOrEqual(9000);
  });

  test("a chunk the output can never take ends the transmission; the image is given up", () => {
    const k = new KittyImages({ tmux: false, random: () => 0 });
    // One chunk per write; the first goes through, the second chunk never fits.
    let accepted = 0;
    const out = recorder((bytes) => {
      if (bytes.length > 5000 || (bytes.length > 100 && accepted >= 1))
        throw new RangeError("beyond capacity");
      accepted++;
      return true;
    });
    k.use("a", 4, 4, noise(96, 96));
    expect(k.pump(out.write)).toBe(true);
    const cmds = out.commands();
    expect(cmds[0]!.keys.a).toBe("T");
    expect(cmds.at(-1)!).toEqual({ keys: { q: "2", m: "0" }, payload: "" });
    expect(k.use("a", 4, 4, noise(96, 96))).toBeNull();
  });

  test("reset ends a transmission cut short, then sends it again from its first chunk", () => {
    const img = noise(64, 64);
    const k = new KittyImages({ tmux: false, random: () => 0 });
    // One chunk per write: the first goes through, then the output is full.
    let allow = 1;
    const out = recorder((b) => {
      if (b.length > 5000) throw new RangeError("beyond capacity");
      return allow-- > 0;
    });
    k.use("a", 4, 4, img);
    expect(k.pump(out.write)).toBe(false);
    expect(out.commands()).toHaveLength(1);
    expect(out.commands()[0]!.keys.m).toBe("1");
    k.reset();
    allow = Number.POSITIVE_INFINITY;
    out.taken.length = 0;
    const id = k.use("a", 4, 4, img)!;
    expect(k.pump(out.write)).toBe(true);
    const cmds = out.commands();
    expect(cmds[0]).toEqual({ keys: { q: "2", m: "0" }, payload: "" });
    expect(cmds[1]!.keys).toMatchObject({ a: "T", i: String(id) });
    expect(cmds.at(-1)!.keys.m).toBe("0");
  });

  test("deleteAll deletes every image in one write", () => {
    const k = new KittyImages({ tmux: true, random: () => 0 });
    const out = recorder();
    k.use("a", 1, 1, flat(2, 2));
    k.use("b", 1, 1, flat(2, 2));
    k.pump(out.write);
    out.taken.length = 0;
    expect(k.deleteAll(out.write)).toBe(true);
    expect(out.taken).toEqual([deleteSequence(1, true) + deleteSequence(2, true)]);
  });
});
