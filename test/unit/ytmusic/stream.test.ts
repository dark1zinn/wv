import { expect, test } from "bun:test";
import { DirectStreams } from "../../../src/providers/ytmusic/stream.ts";

/** A small YouTube: `player` and `visitor_id` answers plus a media host whose URLs open up after a while. */

const NOW = 1_800_000_000_000;
const ID = "vid00000001";
const SIZE = 3_000_000;
const media = (name: string) =>
  `https://media.example/${name}?expire=${NOW / 1000 + 21_540}&clen=${SIZE}`;

const opus = (o: object = {}) => ({
  itag: 251,
  url: media("opus-high"),
  mimeType: 'audio/webm; codecs="opus"',
  bitrate: 150_000,
  averageBitrate: 131_000,
  contentLength: String(SIZE),
  approxDurationMs: "181000",
  ...o,
});

function setup(o: { visitor?: string | null } = {}) {
  const w = {
    now: NOW,
    visitor: o.visitor === undefined ? "known" : o.visitor,
    /** Answer of the player endpoint, by visitor. */
    player: (_visitor: string | null): unknown => ok([opus()]),
    /** Whether the media host serves this byte now. */
    serves: (_at: number): boolean => true,
    issued: 0,
    calls: [] as string[],
    media: [] as string[],
  };
  const fetchFake = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    if (url.startsWith("https://media.example/")) {
      w.media.push(url);
      const at = Number(/bytes=(\d+)-/.exec(headers.get("range")!)![1]);
      return new Response("x", { status: w.serves(at) ? 206 : 403 });
    }
    const endpoint = new URL(url).pathname.split("/").at(-1)!;
    const visitor = headers.get("x-goog-visitor-id");
    w.calls.push(`${endpoint} ${visitor}`);
    expect(headers.get("cookie")).toBeNull();
    if (endpoint === "visitor_id")
      return Response.json({ responseContext: { visitorData: `new${++w.issued}` } });
    const answer = w.player(visitor);
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof fetch;
  const direct = new DirectStreams({
    fetch: fetchFake,
    now: () => w.now,
    sleep: async (ms) => void (w.now += ms),
    visitor: { get: () => w.visitor, set: (id) => void (w.visitor = id) },
  });
  return { w, direct };
}

const ok = (adaptiveFormats: unknown[], details: object = {}) => ({
  playabilityStatus: { status: "OK" },
  streamingData: { adaptiveFormats },
  videoDetails: { videoId: ID, ...details },
});
const BOT = {
  playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you’re not a bot" },
};

test("picks the best opus in the video's own language, not a dub, DRC or video format", async () => {
  const { w, direct } = setup();
  w.player = () =>
    ok([
      {
        itag: 137,
        url: media("video"),
        mimeType: 'video/mp4; codecs="avc1"',
        bitrate: 9e6,
        contentLength: "9",
      },
      opus({
        itag: 140,
        url: media("aac"),
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 190_000,
      }),
      opus({ itag: 249, url: media("opus-low"), bitrate: 60_000 }),
      opus({ url: media("dub"), bitrate: 170_000, audioTrack: { audioIsDefault: false } }),
      opus({ url: media("drc"), bitrate: 165_000, isDrc: true }),
      opus({ audioTrack: { audioIsDefault: true } }),
      { itag: 999, mimeType: "audio/webm", signatureCipher: "s=…" },
    ]);
  expect(await direct.resolve(ID)).toEqual({
    url: media("opus-high"),
    headers: { "User-Agent": expect.stringContaining("Macintosh") },
    expiresAt: NOW + 21_540_000,
    format: { codec: "opus", container: "webm", bitrateKbps: 131 },
    formatId: "251",
    durationMs: 181_000,
    availableAt: NOW,
  });
  w.player = () => ok([opus({ itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"' })]);
  expect((await direct.resolve(ID)).format).toMatchObject({ codec: "mp4a.40.2", container: "m4a" });
});

test("waits until YouTube serves the URL, the middle of the file included", async () => {
  const { w, direct } = setup();
  w.serves = (at) => w.now >= NOW + (at === 0 ? 300 : 1100);
  await direct.resolve(ID);
  expect(w.now - NOW).toBeGreaterThanOrEqual(1100);
  expect(w.now - NOW).toBeLessThan(1400);
});

test("a visitor id whose URLs only serve their start is replaced, one that works is kept", async () => {
  const { w, direct } = setup({ visitor: null });
  // YouTube decides by visitor: URLs for new1 and new2 stop after their start.
  let bad = true;
  w.player = (visitor) => {
    bad = visitor !== "new3";
    return ok([opus()]);
  };
  w.serves = (at) => at === 0 || !bad;
  await direct.resolve(ID);
  expect(w.visitor).toBe("new3");
  await direct.resolve(ID);
  expect(w.calls.slice(-2)).toEqual(["player new3", "player new3"]);

  // It never works: give up in time for yt-dlp to take over, without keeping any of them.
  const never = setup();
  never.w.serves = (at) => at === 0;
  await expect(never.direct.resolve(ID)).rejects.toMatchObject({ kind: "broken" });
  expect(never.w.visitor).toBeNull();
  expect(never.w.now - NOW).toBeLessThan(9000);
});

test("gets a visitor id once and keeps it; a worn-out one is replaced and tried again", async () => {
  const { w, direct } = setup({ visitor: null });
  await direct.resolve(ID);
  await direct.resolve(ID);
  expect(w.calls).toEqual(["visitor_id null", "player new1", "player new1"]);

  const worn = setup({ visitor: "old" });
  worn.w.player = (v) => (v === "old" ? BOT : ok([opus()]));
  await worn.direct.resolve(ID);
  expect(worn.w.calls).toEqual(["player old", "visitor_id null", "player new1"]);

  worn.w.player = () => BOT;
  await expect(worn.direct.resolve(ID)).rejects.toMatchObject({ kind: "bot-check" });
});

test("tells a problem with the video from YouTube having changed", async () => {
  const { w, direct } = setup();
  const kind = async (player: () => unknown) => {
    w.player = player;
    return direct.resolve(ID).then(
      () => "played",
      (e: { kind?: string }) => e.kind,
    );
  };
  const status = (s: string, reason: string) => () => ({
    playabilityStatus: { status: s, reason },
  });
  expect(await kind(status("ERROR", "This video is unavailable"))).toBe("video");
  expect(await kind(status("LOGIN_REQUIRED", "Sign in to confirm your age"))).toBe("video");
  expect(await kind(() => ok([opus()], { isLive: true }))).toBe("video");
  expect(await kind(() => ok([opus()], { videoId: "another0000" }))).toBe("broken");
  // Signature-protected URLs only, a new shape, an error page.
  expect(await kind(() => ok([{ ...opus(), url: undefined, signatureCipher: "s=…" }]))).toBe(
    "broken",
  );
  expect(await kind(() => ({ hello: 1 }))).toBe("broken");
  expect(await kind(() => new Response("<html>", { status: 200 }))).toBe("broken");
  expect(await kind(() => new Response("", { status: 400 }))).toBe("broken");
});
