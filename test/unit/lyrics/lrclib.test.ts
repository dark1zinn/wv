import { describe, expect, test } from "bun:test";
import {
  fetchLyrics,
  LRCLIB_USER_AGENT,
  type LyricsQuery,
} from "../../../src/core/lyrics/lrclib.ts";

const q: LyricsQuery = {
  title: "One More Time",
  artist: "Daft Punk",
  album: "Discovery",
  durationMs: 320_357,
};

const SYNCED = "[00:01.00] One more time";
const PLAIN = "One more time";

/** Fake LRCLIB: `get`/`search` bodies (null → 404, a number → that status); records every request. */
function fakeLrclib(routes: { get?: unknown; search?: unknown }) {
  const calls: { url: URL; headers: Headers }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init?.headers) });
    const body = url.pathname === "/api/get" ? routes.get : routes.search;
    if (typeof body === "number") return new Response("oops", { status: body });
    if (body == null)
      return Response.json({ statusCode: 404, name: "TrackNotFound" }, { status: 404 });
    return Response.json(body);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const run = (fake: { fetch: typeof fetch }, query = q) =>
  fetchLyrics(query, { fetch: fake.fetch, userAgent: LRCLIB_USER_AGENT });

const entry = (duration: number | null, extra: object = {}) => ({
  id: Math.floor(Math.random() * 1e6),
  trackName: "One More Time",
  artistName: "Daft Punk",
  duration,
  instrumental: false,
  hasWordSync: false,
  plainLyrics: PLAIN,
  syncedLyrics: SYNCED,
  ...extra,
});

describe("fetchLyrics", () => {
  test("get hit returns synced + plain without searching", async () => {
    const fake = fakeLrclib({ get: entry(320) });
    expect(await run(fake)).toEqual({ synced: SYNCED, plain: PLAIN, source: "lrclib" });
    expect(fake.calls.map((c) => c.url.pathname)).toEqual(["/api/get"]);
  });

  test("encodes query params with duration in rounded seconds and sends the UA", async () => {
    const fake = fakeLrclib({ get: entry(320) });
    await run(fake, { ...q, title: "Harder, Better & Faster?", artist: "Daft Punk" });
    const [call] = fake.calls;
    expect(call?.url.origin).toBe("https://lrclib.net");
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({
      track_name: "Harder, Better & Faster?",
      artist_name: "Daft Punk",
      album_name: "Discovery",
      duration: "320",
    });
    expect(call?.url.search).toContain("track_name=Harder%2C+Better+%26+Faster%3F");
    expect(call?.headers.get("user-agent")).toBe(LRCLIB_USER_AGENT);
    expect(LRCLIB_USER_AGENT).toMatch(/^wv\/\S+ \(\+https:\/\/github\.com\/[^/]+\/wv\)$/);
  });

  test("omits album_name when the album is unknown", async () => {
    const fake = fakeLrclib({ get: entry(320) });
    await run(fake, { ...q, album: null });
    expect(fake.calls[0]?.url.searchParams.has("album_name")).toBe(false);
  });

  test("get 404 → search picks the closest duration within ±2 s", async () => {
    const fake = fakeLrclib({
      search: [
        entry(367, { syncedLyrics: "[00:01.00] radio edit" }),
        entry(322.2, { syncedLyrics: "[00:01.00] too far" }),
        entry(318.6, { syncedLyrics: "[00:01.00] close" }),
        entry(320.9, { syncedLyrics: "[00:01.00] closest" }),
        entry(null, { syncedLyrics: "[00:01.00] no duration" }),
      ],
    });
    expect((await run(fake))?.synced).toBe("[00:01.00] closest");
    const search = fake.calls[1]?.url;
    expect(search?.pathname).toBe("/api/search");
    expect(Object.fromEntries(search?.searchParams ?? [])).toEqual({
      track_name: "One More Time",
      artist_name: "Daft Punk",
    });
  });

  test("search prefers a synced entry over a closer plain-only one", async () => {
    const fake = fakeLrclib({
      search: [entry(320.3, { syncedLyrics: null }), entry(321.5, { plainLyrics: "synced one" })],
    });
    expect(await run(fake)).toEqual({ synced: SYNCED, plain: "synced one", source: "lrclib" });
  });

  test("nothing within ±2 s → null", async () => {
    const fake = fakeLrclib({ search: [entry(323), entry(317)] });
    expect(await run(fake)).toBeNull();
  });

  test("search 404 → null", async () => {
    expect(await run(fakeLrclib({}))).toBeNull();
  });

  test("instrumental entries are skipped while lyrics exist, else mean known-empty", async () => {
    const instrumental = entry(320, { instrumental: true, plainLyrics: null, syncedLyrics: null });
    const withLyrics = fakeLrclib({ search: [instrumental, entry(321.8)] });
    expect((await run(withLyrics))?.synced).toBe(SYNCED);
    const onlyInstrumental = fakeLrclib({ search: [instrumental] });
    expect(await run(onlyInstrumental)).toEqual({ synced: null, plain: null, source: "lrclib" });
  });

  test("instrumental get hit is known-empty without searching", async () => {
    const fake = fakeLrclib({
      get: entry(320, { instrumental: true, plainLyrics: null, syncedLyrics: null }),
    });
    expect(await run(fake)).toEqual({ synced: null, plain: null, source: "lrclib" });
    expect(fake.calls).toHaveLength(1);
  });

  test("plain-only get hit is upgraded by a synced search hit, else kept", async () => {
    const plainOnly = entry(320, { syncedLyrics: "", plainLyrics: "exact plain" });
    const upgraded = fakeLrclib({ get: plainOnly, search: [entry(320.5)] });
    expect(await run(upgraded)).toEqual({ synced: SYNCED, plain: PLAIN, source: "lrclib" });
    const kept = fakeLrclib({ get: plainOnly, search: [entry(320.5, { syncedLyrics: null })] });
    expect(await run(kept)).toEqual({ synced: null, plain: "exact plain", source: "lrclib" });
  });

  test("5xx throws instead of looking like a miss", async () => {
    await expect(run(fakeLrclib({ get: 503 }))).rejects.toThrow("HTTP 503");
    await expect(run(fakeLrclib({ search: 500 }))).rejects.toThrow("HTTP 500");
  });

  test("malformed body throws", async () => {
    await expect(run(fakeLrclib({ get: { duration: "long" } }))).rejects.toThrow();
  });

  test("respects baseUrl", async () => {
    const fake = fakeLrclib({ get: entry(320) });
    await fetchLyrics(q, { fetch: fake.fetch, userAgent: "x", baseUrl: "http://127.0.0.1:9/" });
    expect(fake.calls[0]?.url.href).toStartWith("http://127.0.0.1:9/api/get?");
  });
});
