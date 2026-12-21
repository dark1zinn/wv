#!/usr/bin/env bun
/**
 * Records raw InnerTube responses for the YTM mapping tests: `bun scripts/record-ytm-fixtures.ts [scenario…]`.
 * Each scenario runs one real client call against YouTube Music and writes every exchange it made to
 * test/fixtures/ytm/<scenario>.json.gz (tracking noise stripped). Tests replay them offline via replayFetch.
 *
 * `--cookies <file>` (a JSON `Cookie[]` of youtube.com cookies) records the logged-in library scenarios instead
 * (read-only requests). Before anything is written, account name, handle, owned playlist titles and other owners'
 * names become fakes, and test/fixtures/ytm/scrub.ts trims every list to ≤ 5 rows and replaces ids, continuation
 * tokens and opaque blobs. The signed-out scenario uses obviously fake cookies and lands in
 * test/fixtures/ytm/signed-out/, since its request keys collide with the logged-in ones.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AccountInfo, ProviderPlaylist } from "../src/providers/types.ts";
import { createYtMusicClient, type YtMusicClient } from "../src/providers/ytmusic/client.ts";
import type { Cookie } from "../src/tools/cookies.ts";
import {
  type Exchange,
  FIXTURE_DIR,
  type FixtureFile,
  inputUrl,
  requestKey,
  stripResponse,
} from "../test/fixtures/ytm/replay.ts";
import { createScrubber } from "../test/fixtures/ytm/scrub.ts";

let exchanges: Exchange[] = [];
const recordingFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const res = await fetch(input, init);
  const body = typeof init?.body === "string" ? init.body : undefined;
  exchanges.push({
    key: requestKey(inputUrl(input), body),
    status: res.status,
    body: stripResponse(await res.clone().json()),
  });
  return res;
};
const client = createYtMusicClient({ fetch: recordingFetch });

async function writeFixture(name: string, list: Exchange[], dir = FIXTURE_DIR): Promise<void> {
  const file: FixtureFile = {
    scenario: name,
    recordedAt: new Date().toISOString(),
    exchanges: list,
  };
  const gz = Bun.gzipSync(JSON.stringify(file), { level: 9 });
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, `${name}.json.gz`), gz);
  console.log(`${name}: ${list.length} exchange(s), ${(gz.length / 1024).toFixed(1)} KiB`);
}

/** First string value under `key` anywhere in `value`'s runs (`{ runs: [{ text }] }`) or plain strings. */
function findText(value: unknown, key: string): string | undefined {
  if (Array.isArray(value)) {
    for (const v of value) {
      const t = findText(v, key);
      if (t) return t;
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === key) {
        if (typeof v === "string") return v;
        const runs: unknown = v && typeof v === "object" && "runs" in v ? v.runs : undefined;
        if (Array.isArray(runs))
          return runs
            .map((r: unknown) => (r && typeof r === "object" && "text" in r ? String(r.text) : ""))
            .join("");
      }
      const t = findText(v, key);
      if (t) return t;
    }
  }
  return undefined;
}

/** Replaces personal strings: `exact` only as whole string values, `anywhere` inside any string (keys included). */
function sanitize(
  list: Exchange[],
  exact: Map<string, string>,
  anywhere: Map<string, string>,
): Exchange[] {
  const fix = (s: string): string => {
    const whole = exact.get(s);
    if (whole !== undefined) return whole;
    let out = s;
    for (const [from, to] of anywhere) out = out.replaceAll(from, to);
    return out;
  };
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return fix(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return list.map((ex) => ({ ...ex, key: fix(ex.key), body: walk(ex.body) }));
}

async function recordLoggedIn(cookiesFile: string): Promise<void> {
  const cookies = (await Bun.file(cookiesFile).json()) as Cookie[];
  const yt: YtMusicClient = createYtMusicClient({ fetch: recordingFetch, cookies });
  const files: Record<string, Exchange[]> = {};
  const scenario = async (name: string, fn: () => Promise<unknown>) => {
    exchanges = [];
    await fn();
    files[name] = exchanges;
  };

  let library: ProviderPlaylist[] = [];
  let account: AccountInfo = { name: "" };
  await scenario("account", async () => {
    account = await yt.account();
  });
  await scenario("library-playlists", async () => {
    library = (await yt.libraryPlaylists()).items;
  });
  await scenario("liked-tracks", async () => {
    const first = await yt.likedTracks();
    if (first.next) await yt.likedTracks(first.next);
  });
  // An owned playlist long enough to page, preferably one with unavailable rows (none is detectable up front).
  const owned = library
    .filter((p) => p.writable)
    .sort((a, b) => (b.trackCount ?? 0) - (a.trackCount ?? 0))[0];
  if (owned) {
    await scenario("playlist-owned", async () => {
      await yt.playlist(owned.id);
      const first = await yt.playlistItems(owned.id);
      if (first.next) await yt.playlistItems(owned.id, first.next);
    });
  }
  const saved = library.find((p) => !p.writable && p.owner?.id);
  if (saved) await scenario("playlist-saved", () => yt.playlist(saved.id));

  const menu = files.account?.[0]?.body;
  const exact = new Map<string, string>();
  const anywhere = new Map<string, string>([[account.name, "Test User"]]);
  const handle = findText(menu, "channelHandle");
  if (handle) anywhere.set(handle, "@testuser");
  let n = 0;
  for (const p of library) {
    n++;
    if (p.writable) {
      const title = `Owned Playlist ${n}`;
      if (p.name.length >= 5) anywhere.set(p.name, title);
      else exact.set(p.name, title);
    }
    const owner = p.owner;
    if (owner && owner.id !== account.id) {
      if (owner.name.length >= 4) anywhere.set(owner.name, `Other User ${n}`);
      else exact.set(owner.name, `Other User ${n}`);
    }
  }
  // Names first, then trimming and every id, token and blob (one scrubber, so ids stay consistent across files).
  const scrubber = createScrubber();
  for (const [name, list] of Object.entries(files))
    await writeFixture(name, scrubber.scrub(sanitize(list, exact, anywhere)));

  // Dead login: InnerTube answers signed out (`logged_in=0`).
  const fake = (name: string): Cookie => ({
    name,
    value: `fake-${name}-value`,
    domain: ".youtube.com",
    path: "/",
    expires: 0,
    secure: true,
    httpOnly: false,
  });
  const dead = createYtMusicClient({
    fetch: recordingFetch,
    cookies: ["SAPISID", "__Secure-3PAPISID", "SID", "HSID", "SSID"].map(fake),
  });
  exchanges = [];
  await dead.account().catch(() => undefined);
  await dead.likedTracks().catch(() => undefined);
  await writeFixture("signed-out", exchanges, join(FIXTURE_DIR, "signed-out"));
}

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
  // Its own seed: the `next` request for a track scenario's video would share that scenario's request key.
  "radio-harder-better-faster-stronger": () => client.radio("JhulBGMA7G4", 5),
  "missing-items": async () => [
    await client.album("MPREb_xxxxxxxxxxxxx"),
    await client.artist("UCxxxxxxxxxxxxxxxxxxxxxx"),
    await client.track("xxxxxxxxxxx"),
  ],
};

const args = process.argv.slice(2);
const cookiesAt = args.indexOf("--cookies");
if (cookiesAt >= 0) {
  const file = args[cookiesAt + 1];
  if (!file) throw new Error("--cookies needs a file");
  await recordLoggedIn(file);
} else {
  for (const name of args.length > 0 ? args : Object.keys(SCENARIOS)) {
    const scenario = SCENARIOS[name];
    if (!scenario)
      throw new Error(`unknown scenario ${name}; known: ${Object.keys(SCENARIOS).join(", ")}`);
    exchanges = [];
    await scenario();
    await writeFixture(name, exchanges);
  }
}
