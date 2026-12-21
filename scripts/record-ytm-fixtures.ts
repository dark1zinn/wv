#!/usr/bin/env bun
/**
 * Records raw InnerTube responses for the YTM mapping tests: `bun scripts/record-ytm-fixtures.ts [scenario…]`.
 * Each scenario runs one real client call against YouTube Music and writes every exchange it made to
 * test/fixtures/ytm/<scenario>.json.gz (tracking noise stripped). Tests replay them offline via replayFetch.
 */
import { join } from "node:path";
import { createYtMusicClient } from "../src/providers/ytmusic/client.ts";
import {
  type Exchange,
  FIXTURE_DIR,
  type FixtureFile,
  inputUrl,
  requestKey,
  stripResponse,
} from "../test/fixtures/ytm/replay.ts";

let exchanges: Exchange[] = [];
const client = createYtMusicClient({
  fetch: async (input, init) => {
    const res = await fetch(input, init);
    const body = typeof init?.body === "string" ? init.body : undefined;
    exchanges.push({
      key: requestKey(inputUrl(input), body),
      status: res.status,
      body: stripResponse(await res.clone().json()),
    });
    return res;
  },
});

const SCENARIOS: Record<string, () => Promise<unknown>> = {
  "search-daft-punk-one-more-time": () =>
    client.search("daft punk one more time", { kinds: ["track", "album", "artist"], limit: 10 }),
  "search-songs-calvin-harris": () =>
    client.searchTracks("calvin harris this is what you came for", "song", 5),
  "search-videos-queen": () => client.searchTracks("queen bohemian rhapsody", "video", 3),
  "album-discovery": () => client.album("MPREb_7ltM34kr0mH"),
  "album-single-one-more-time": () => client.album("MPREb_uWQeJO6Z53u"),
  "album-compilation-guardians": () => client.album("MPREb_WDkg5HaYQDO"),
  "artist-daft-punk": () => client.artist("UCRr1xG_2WIDs18a6cIiCxeA"),
  "track-song-one-more-time": () => client.track("fa5IWHDbftI"),
  "track-video-bohemian-rhapsody": () => client.track("fJ9rUzIMcZQ"),
  "missing-items": async () => [
    await client.album("MPREb_xxxxxxxxxxxxx"),
    await client.artist("UCxxxxxxxxxxxxxxxxxxxxxx"),
    await client.track("xxxxxxxxxxx"),
  ],
};

const wanted = process.argv.slice(2);
for (const name of wanted.length > 0 ? wanted : Object.keys(SCENARIOS)) {
  const scenario = SCENARIOS[name];
  if (!scenario)
    throw new Error(`unknown scenario ${name}; known: ${Object.keys(SCENARIOS).join(", ")}`);
  exchanges = [];
  await scenario();
  const file: FixtureFile = { scenario: name, recordedAt: new Date().toISOString(), exchanges };
  const gz = Bun.gzipSync(JSON.stringify(file), { level: 9 });
  await Bun.write(join(FIXTURE_DIR, `${name}.json.gz`), gz);
  console.log(`${name}: ${exchanges.length} exchange(s), ${(gz.length / 1024).toFixed(1)} KiB`);
}
