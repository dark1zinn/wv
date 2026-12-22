import { expect, test } from "bun:test";
import type { FetchLike } from "../../../src/core/net/http.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import { createYtMusicClient } from "../../../src/providers/ytmusic/client.ts";
import { inputUrl, loadFixtures, replayFetch, requestKey } from "../../fixtures/ytm/replay.ts";

// The watch pages are recorded; the lyrics pages below are hand-written (invented text) in InnerTube's shape.
const NO_LIMIT = { requests: 1000, windowMs: 1, jitterMs: 0 };
const SONG = "fa5IWHDbftI";
const SONG_LYRICS_TAB = "MPLYt_7ltM34kr0mH-1";
const VIDEO = "fJ9rUzIMcZQ";
const VIDEO_LYRICS_TAB = "MPLYt_wUbiMNbaE6O";
const NO_TAB = "zzzzzzzzzzz";

const pages: Record<string, unknown> = {
  [`browse|browseId=${SONG_LYRICS_TAB}`]: {
    contents: {
      sectionListRenderer: {
        contents: [
          {
            musicDescriptionShelfRenderer: {
              description: {
                runs: [
                  { text: "Paper boats on a quiet line\nCounting lamps till half past nine\n" },
                ],
              },
              footer: { runs: [{ text: "Source: Example Lyrics" }] },
            },
          },
        ],
      },
    },
  },
  [`browse|browseId=${VIDEO_LYRICS_TAB}`]: {
    contents: { messageRenderer: { text: { runs: [{ text: "Lyrics not available" }] } } },
  },
  [`next|videoId=${NO_TAB}`]: {
    contents: {
      singleColumnMusicWatchNextResultsRenderer: {
        tabbedRenderer: {
          watchNextTabbedResultsRenderer: {
            tabs: [
              { tabRenderer: { title: "Up next" } },
              { tabRenderer: { title: "Lyrics", unselectable: true } },
            ],
          },
        },
      },
    },
  },
};

function client(fail?: string) {
  const replay = replayFetch(loadFixtures());
  const fetch: FetchLike = async (input, init) => {
    const key = requestKey(inputUrl(input), typeof init?.body === "string" ? init.body : undefined);
    if (key === fail) return new Response("unavailable", { status: 503 });
    const page = pages[key];
    if (page) return Response.json(page);
    return replay(input, init);
  };
  return createYtMusicClient({ fetch, rateLimit: NO_LIMIT });
}

test("plain lyrics from the video's Lyrics tab", async () => {
  expect(await client().lyrics(SONG)).toBe(
    "Paper boats on a quiet line\nCounting lamps till half past nine",
  );
});

test("no lyrics: a 'not available' page, no Lyrics endpoint, or not a video id", async () => {
  expect(await client().lyrics(VIDEO)).toBeNull();
  expect(await client().lyrics(NO_TAB)).toBeNull();
  expect(await client().lyrics("bad id")).toBeNull();
});

test("a failing lyrics page is an error, not a miss", async () => {
  const err = await client(`browse|browseId=${SONG_LYRICS_TAB}`)
    .lyrics(SONG)
    .then(
      () => null,
      (e: unknown) => e,
    );
  expect(err).toBeInstanceOf(ProviderError);
});
