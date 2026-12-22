import { describe, expect, test } from "bun:test";
import { SpotifyPlaybackError } from "../../../src/daemon/engine/spotify.ts";
import { createSpotifyApiClient } from "../../../src/providers/spotify-api/client.ts";
import { createSpotifyPlayer } from "../../../src/providers/spotify-api/player.ts";
import { FakeSpotify, type FakeSpotifyOptions, playerApi } from "../../fakes/spotify-player.ts";
import { fakeClock, fakeFetch, json, NO_LIMIT, type Route, tokens } from "./helpers.ts";

const A = "spotify:track:4uLU6hMCjMI75M1A2tKUQC";
const B = "spotify:track:1301WleyT98MSxVHPZCA6M";

function setup(opts: Partial<FakeSpotifyOptions> = {}) {
  const clock = fakeClock();
  const fake = new FakeSpotify({ now: () => clock.t, ...opts });
  return { clock, fake, api: playerApi(fake, clock) };
}

/** The player endpoints over a hand-written route (for answers the fake doesn't give). */
function withRoute(api: Route, token?: Route) {
  const clock = fakeClock();
  const fetch = fakeFetch({ api, ...(token && { token }) });
  const client = createSpotifyApiClient({
    tokens: tokens(),
    onTokens: () => {},
    fetch,
    clock,
    rateLimit: NO_LIMIT,
  });
  return { clock, fetch, player: createSpotifyPlayer(client) };
}

async function failure(p: Promise<unknown>): Promise<SpotifyPlaybackError> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof SpotifyPlaybackError))
    throw new Error(`expected SpotifyPlaybackError, got ${String(e)}`);
  return e;
}

describe("reading", () => {
  test("devices: restricted ones are listed as such, no remote volume is null, unaddressable ones are dropped", async () => {
    const { player } = withRoute(() =>
      json({
        devices: [
          {
            id: "a",
            name: "Desktop",
            type: "Computer",
            is_active: true,
            is_restricted: false,
            volume_percent: 70,
            supports_volume: true,
          },
          {
            id: "b",
            name: "TV",
            type: "TV",
            is_active: false,
            is_restricted: true,
            volume_percent: 30,
            supports_volume: false,
          },
          {
            id: null,
            name: "Ghost",
            type: "Speaker",
            is_active: false,
            is_restricted: true,
            volume_percent: null,
          },
          { id: "c", name: "Minimal" },
        ],
      }),
    );
    expect(await player.devices()).toEqual([
      { id: "a", name: "Desktop", type: "Computer", active: true, restricted: false, volume: 70 },
      { id: "b", name: "TV", type: "TV", active: false, restricted: true, volume: null },
      { id: "c", name: "Minimal", type: "Unknown", active: false, restricted: false, volume: null },
    ]);
  });

  test("204 (nothing plays anywhere) is null, not a parse error", async () => {
    const { api } = setup();
    expect(await api.playback()).toBeNull();
  });

  test("a relinked track reports both URIs; position follows the clock", async () => {
    const { api, fake, clock } = setup();
    fake.relink[A] = B;
    await api.play("dev-desktop", A, 10_000);
    clock.t += 5000;
    expect(await api.playback()).toEqual({
      device: {
        id: "dev-desktop",
        name: "Desktop",
        type: "Computer",
        active: true,
        restricted: false,
        volume: 60,
      },
      playing: true,
      uri: B,
      linkedFromUri: A,
      progressMs: 15_000,
      durationMs: 180_000,
    });
  });

  test("episodes and ads have no track URI", async () => {
    const { api, fake } = setup();
    fake.user.play("spotify:episode:512ojhOuo1ktJprKbVcKyQ", "dev-phone");
    expect((await api.playback())?.uri).toBeNull();
    fake.user.ad();
    const ad = await api.playback();
    expect(ad?.uri).toBeNull();
    expect(ad?.progressMs).toBe(0);
  });
});

describe("commands", () => {
  test("play sends the one URI and the position to the device; resume sends no body", async () => {
    const { api, fake } = setup();
    await api.play("dev-phone", A, 1234.4);
    await api.pause("dev-phone");
    await api.resume("dev-phone");
    await api.seek("dev-phone", 5000);
    await api.setVolume("dev-phone", 33);
    expect(fake.calls.map((c) => [c.method, c.path, c.query, c.body])).toEqual([
      ["PUT", "me/player/play", { device_id: "dev-phone" }, { uris: [A], position_ms: 1234 }],
      ["PUT", "me/player/pause", { device_id: "dev-phone" }, undefined],
      ["PUT", "me/player/play", { device_id: "dev-phone" }, undefined],
      ["PUT", "me/player/seek", { position_ms: "5000", device_id: "dev-phone" }, undefined],
      ["PUT", "me/player/volume", { volume_percent: "33", device_id: "dev-phone" }, undefined],
    ]);
    expect(fake.truth()).toMatchObject({
      deviceId: "dev-phone",
      uri: A,
      playing: true,
      progressMs: 5000,
    });
    expect(fake.devices.get("dev-phone")?.volume).toBe(33);
  });

  test("player requests don't wait behind paced library writes", async () => {
    const clock = fakeClock();
    const fetch = fakeFetch({ api: () => new Response(null, { status: 204 }) });
    const client = createSpotifyApiClient({ tokens: tokens(), onTokens: () => {}, fetch, clock });
    await client.request("PUT", "me/library", { query: { uris: A } });
    await client.request("PUT", "me/library", { query: { uris: B } });
    const paced = clock.sleeps.length;
    expect(paced).toBeGreaterThan(0);
    const t = clock.t;
    await createSpotifyPlayer(client).pause("dev");
    expect(clock.sleeps.length).toBe(paced);
    expect(clock.t).toBe(t);
  });
});

describe("failures", () => {
  test("a free account: every command is premium, reading still works", async () => {
    const { api } = setup({ premium: false });
    expect(await api.devices()).toHaveLength(2);
    expect((await failure(api.play("dev-desktop", A, 0))).reason).toBe("premium");
    expect((await failure(api.pause("dev-desktop"))).reason).toBe("premium");
  });

  test("device gone: no-device; refusing remote control or volume: restricted", async () => {
    const { api, fake } = setup();
    fake.addDevice({ id: "dev-tv", name: "TV", type: "TV", restricted: true });
    fake.addDevice({ id: "dev-speaker", name: "Speaker", volume: null });
    expect((await failure(api.play("nope", A, 0))).reason).toBe("no-device");
    expect((await failure(api.resume("dev-desktop"))).reason).toBe("no-device");
    expect((await failure(api.play("dev-tv", A, 0))).reason).toBe("restricted");
    expect((await failure(api.setVolume("dev-speaker", 10))).reason).toBe("restricted");
  });

  test("a malformed track is the track's fault, not Spotify's", async () => {
    const { api } = setup();
    expect((await failure(api.play("dev-desktop", "spotify:track:nope", 0))).reason).toBe("track");
  });

  test("long Retry-After: rate-limited at once with the wait; a short one is waited out", async () => {
    const { api, fake, clock } = setup();
    fake.rateLimit(1, 60);
    const e = await failure(api.pause("dev-desktop"));
    expect(e.reason).toBe("rate-limited");
    expect(e.retryAfterMs).toBe(60_000);
    expect(clock.sleeps).toEqual([]);
    fake.rateLimit(1, 1);
    await api.play("dev-desktop", A, 0);
    expect(clock.sleeps).toEqual([1000]);
  });

  test("5xx is retried once quickly, then unavailable; the network down is unavailable", async () => {
    const { api, fake, clock } = setup();
    fake.fail(2, 502);
    expect((await failure(api.playback())).reason).toBe("unavailable");
    expect(clock.sleeps).toHaveLength(1);
    expect(clock.sleeps[0]).toBeLessThanOrEqual(500);
    fake.down = true;
    expect((await failure(api.devices())).reason).toBe("unavailable");
  });

  test("a rejected login or a missing scope is auth", async () => {
    const { player } = withRoute(
      () => json({ error: { status: 401, message: "The access token expired" } }, 401),
      () => json({ error: "invalid_grant", error_description: "Refresh token revoked" }, 400),
    );
    expect((await failure(player.playback())).reason).toBe("auth");
    const scope = withRoute(() =>
      json({ error: { status: 403, message: "Insufficient client scope" } }, 403),
    );
    expect((await failure(scope.player.pause("dev"))).reason).toBe("auth");
  });
});
