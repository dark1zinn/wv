import { describe, expect, test } from "bun:test";
import type { Config } from "../../../src/core/config/schema.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { SpotifyPlaybackError } from "../../../src/daemon/engine/spotify.ts";
import { SpotifySourceService } from "../../../src/daemon/spotify-source.ts";
import { type FakeDeviceInit, FakeSpotify, playerApi } from "../../fakes/spotify-player.ts";

const ID = "4uLU6hMCjMI75M1A2tKUQC";

function setup(
  over: Partial<Config["sources"]["spotify"]> = {},
  opts: {
    devices?: FakeDeviceInit[];
    loggedIn?: boolean;
    librespot?: { ensure(): Promise<string> } | null;
    onSleep?: (t: number, fake: FakeSpotify) => void;
  } = {},
) {
  const clock = {
    t: Date.UTC(2026, 11, 1),
    now: () => clock.t,
    sleep: async (ms: number) => {
      clock.t += ms;
      opts.onSleep?.(clock.t, fake);
    },
  };
  const fake = new FakeSpotify({ now: clock.now, ...(opts.devices && { devices: opts.devices }) });
  const api = playerApi(fake, clock);
  const config: Config["sources"]["spotify"] = {
    enabled: true,
    engine: "spotify-connect",
    device: "",
    ...over,
  };
  const source = new SpotifySourceService({
    config,
    api: () => (opts.loggedIn === false ? null : api),
    librespot: opts.librespot ?? null,
    log: nullLogger,
    now: clock.now,
    sleep: clock.sleep,
  });
  return {
    clock,
    fake,
    config,
    source,
    deviceLists: () => fake.requests("GET", "me/player/devices").length,
  };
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

const deviceOf = async (s: SpotifySourceService) => (await s.playable(ID)).deviceId;

describe("enabled", () => {
  test("follows the setting; a missing login is an error that says what to do", async () => {
    expect(setup().source.enabled()).toBe(true);
    expect(setup({ enabled: false }).source.enabled()).toBe(false);
    const { source } = setup({}, { loggedIn: false });
    expect(source.enabled()).toBe(true);
    await expect(source.playable(ID)).rejects.toMatchObject({ reason: "auth" });
  });
});

describe("choosing the device", () => {
  test("the playable is the track's URI on the chosen device", async () => {
    expect(await setup().source.playable(ID)).toEqual({
      kind: "connect",
      uri: `spotify:track:${ID}`,
      deviceId: "dev-desktop",
    });
  });

  test("sources.spotify.device by name, case-insensitively", async () => {
    expect(await deviceOf(setup({ device: "pixel" }).source)).toBe("dev-phone");
  });

  test("else the active device, else a computer, else the first; never a restricted one", async () => {
    const devices: FakeDeviceInit[] = [
      { id: "tv", name: "TV", type: "TV", restricted: true },
      { id: "spk", name: "Kitchen", type: "Speaker" },
      { id: "pc", name: "Laptop", type: "Computer" },
      { id: "phone", name: "Phone", type: "Smartphone" },
    ];
    const h = setup({}, { devices });
    expect(await deviceOf(h.source)).toBe("pc");
    h.fake.user.play(`spotify:track:${ID}`, "phone");
    h.source.reset();
    expect(await deviceOf(h.source)).toBe("phone");
    h.fake.user.play(`spotify:track:${ID}`, "tv");
    h.source.reset();
    expect(await deviceOf(h.source)).toBe("pc");
    const noPc = setup({}, { devices: devices.filter((d) => d.id !== "pc") });
    expect(await deviceOf(noPc.source)).toBe("spk");
  });

  test("errors say what to do", async () => {
    const missing = await failure(setup({ device: "Den" }).source.playable(ID));
    expect(missing.reason).toBe("no-device");
    expect(missing.message).toContain('"Den"');
    expect(missing.message).toContain("sources.spotify.device");

    const tv = [{ id: "tv", name: "TV", type: "TV", restricted: true }];
    expect(
      (await failure(setup({ device: "tv" }, { devices: tv }).source.playable(ID))).reason,
    ).toBe("restricted");
    expect((await failure(setup({}, { devices: tv }).source.playable(ID))).reason).toBe(
      "restricted",
    );

    const none = await failure(setup({}, { devices: [] }).source.playable(ID));
    expect(none.reason).toBe("no-device");
    expect(none.message).toContain("open Spotify");

    const out = await failure(setup({}, { loggedIn: false }).source.playable(ID));
    expect(out.reason).toBe("auth");
    expect(out.message).toContain("wv login spotify --api");
  });

  test("a free account is found out by the engine, not here: reading devices works", async () => {
    const h = setup();
    h.fake.premium = false;
    expect(await deviceOf(h.source)).toBe("dev-desktop");
  });
});

describe("device list cache", () => {
  test("kept for 30 s; a device missing from it is looked up again at once", async () => {
    const h = setup({ device: "Den" });
    await failure(h.source.playable(ID));
    expect(h.deviceLists()).toBe(1);
    h.fake.addDevice({ id: "den", name: "Den" });
    expect(await deviceOf(h.source)).toBe("den");
    expect(h.deviceLists()).toBe(2);
    await deviceOf(h.source);
    expect(h.deviceLists()).toBe(2);
    h.clock.t += 31_000;
    await deviceOf(h.source);
    expect(h.deviceLists()).toBe(3);
  });

  test("reset forgets it (config changed, new login)", async () => {
    const h = setup();
    await deviceOf(h.source);
    h.config.device = "Pixel";
    h.source.reset();
    expect(await deviceOf(h.source)).toBe("dev-phone");
    expect(h.deviceLists()).toBe(2);
  });
});

describe("librespot", () => {
  test("starts librespot, then waits for its device to show up", async () => {
    let ensured = 0;
    const start = Date.UTC(2026, 11, 1);
    const h = setup(
      { engine: "librespot" },
      {
        librespot: {
          ensure: async () => {
            ensured++;
            return "wv";
          },
        },
        onSleep: (t, fake) => {
          if (t - start >= 2000 && !fake.devices.has("wv-id")) {
            fake.addDevice({ id: "wv-id", name: "wv", type: "Computer" });
          }
        },
      },
    );
    expect(await deviceOf(h.source)).toBe("wv-id");
    expect(ensured).toBe(1);
    expect(h.clock.t - start).toBeGreaterThanOrEqual(2000);
    expect(h.clock.t - start).toBeLessThan(3000);
    const view = await h.source.view();
    expect(view.devices.find((d) => d.selected)?.name).toBe("wv");
  });

  test("a device that never shows up, librespot failing to start, or missing: clear errors", async () => {
    const never = setup({ engine: "librespot" }, { librespot: { ensure: async () => "wv" } });
    const e = await failure(never.source.playable(ID));
    expect(e.reason).toBe("no-device");
    expect(e.message).toContain('"wv"');
    expect(never.clock.t - Date.UTC(2026, 11, 1)).toBeLessThanOrEqual(7000);

    const broken = setup(
      { engine: "librespot" },
      {
        librespot: {
          ensure: async () => {
            throw new Error("librespot exited with code 1");
          },
        },
      },
    );
    const b = await failure(broken.source.playable(ID));
    expect(b.reason).toBe("unavailable");
    expect(b.message).toContain("exited with code 1");

    const missing = await failure(setup({ engine: "librespot" }).source.playable(ID));
    expect(missing.reason).toBe("unavailable");
    expect(missing.message).toContain("install librespot");
  });
});

describe("view", () => {
  test("lists the devices and marks the one wv would use", async () => {
    const v = await setup({}, {}).source.view();
    expect(v).toEqual({
      enabled: true,
      engine: "spotify-connect",
      problem: null,
      devices: [
        { name: "Desktop", type: "Computer", active: false, restricted: false, selected: true },
        { name: "Pixel", type: "Smartphone", active: false, restricted: false, selected: false },
      ],
    });
  });

  test("says why Spotify can't play", async () => {
    expect((await setup({ enabled: false }).source.view()).problem).toBeNull();
    expect((await setup({}, { loggedIn: false }).source.view()).problem).toContain(
      "wv login spotify --api",
    );
    expect((await setup({ device: "Den" }).source.view()).problem).toContain('"Den"');
  });
});

test("a refusal stays visible with a device online, until Spotify plays or the settings change", async () => {
  const { source } = setup();
  const problem = async () => (await source.view()).problem;
  expect(await problem()).toBeNull();
  source.report(new SpotifyPlaybackError("premium", "needs Premium"));
  expect(await problem()).toBe("needs Premium");
  source.report(null);
  expect(await problem()).toBeNull();
  source.report(new SpotifyPlaybackError("premium", "needs Premium"));
  source.reset();
  expect(await problem()).toBeNull();
  // Going offline is what the device list shows by itself.
  source.report(new SpotifyPlaybackError("no-device", "offline"));
  expect(await problem()).toBeNull();
});
