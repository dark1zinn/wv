/** Live YouTube Music smoke checks; run with `WV_NET_TESTS=1 bun test test/unit/ytmusic/live.test.ts`. */
import { describe, expect, test } from "bun:test";
import { createYtMusicClient } from "../../../src/providers/ytmusic/client.ts";

const live = process.env.WV_NET_TESTS === "1";
const DAFT_PUNK = "UCRr1xG_2WIDs18a6cIiCxeA";

describe.skipIf(!live)("ytmusic live", () => {
  const client = createYtMusicClient();

  test("search all kinds", async () => {
    const r = await client.search("daft punk one more time", {
      kinds: ["track", "album", "artist"],
      limit: 5,
    });
    expect(r.tracks.some((t) => t.artists.some((a) => a.id === DAFT_PUNK))).toBe(true);
    for (const t of r.tracks) expect(t.durationMs).toBeGreaterThan(0);
    expect(r.albums.length).toBeGreaterThan(0);
    expect(r.artists[0]?.id).toBe(DAFT_PUNK);
  }, 20_000);

  test("album Discovery", async () => {
    const a = await client.album("MPREb_7ltM34kr0mH");
    expect(a?.title).toBe("Discovery");
    expect(a?.tracks.length).toBe(14);
  }, 20_000);

  test("artist top tracks have durations", async () => {
    const a = await client.artist(DAFT_PUNK);
    expect(a?.topTracks.length).toBeGreaterThan(0);
    for (const t of a?.topTracks ?? []) expect(t.durationMs).toBeGreaterThan(0);
  }, 20_000);

  test("video search names artists", async () => {
    const v = await client.searchTracks("queen bohemian rhapsody", "video", 3);
    expect(v.length).toBe(3);
    for (const t of v) {
      expect(t.kind).toBe("video");
      expect(t.artists.length).toBeGreaterThan(0);
    }
  }, 20_000);
});
