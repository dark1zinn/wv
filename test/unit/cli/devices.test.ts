import { afterEach, expect, test } from "bun:test";
import { runCommand } from "citty";
import { devices, devicesLines } from "../../../src/cli/commands/devices.ts";
import type { CliContext } from "../../../src/cli/context.ts";
import { statusLines } from "../../../src/cli/format.ts";
import { createOut } from "../../../src/cli/output.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { resolvePaths } from "../../../src/core/paths.ts";
import type { PlayerSnapshot, SpotifySourceView } from "../../../src/ipc/protocol.ts";
import { type FakeDaemon, type FakeState, startFakeDaemon } from "../../fakes/daemon.ts";

let fake: FakeDaemon | undefined;
afterEach(() => {
  fake?.close();
  fake = undefined;
});

const plain = createOut(
  { json: false, color: "never", quiet: false, verbose: false, noDaemon: true },
  { stdout: { write: () => true }, stderr: { write: () => true }, env: {} },
);

const KITCHEN = { name: "Kitchen", type: "Speaker", active: true, restricted: false };
const WORK = { name: "Work PC", type: "Computer", active: false, restricted: true };

function view(o: Partial<SpotifySourceView> = {}): SpotifySourceView {
  return {
    enabled: true,
    engine: "spotify-connect",
    problem: null,
    devices: [
      { ...KITCHEN, selected: true },
      { ...WORK, selected: false },
    ],
    ...o,
  };
}

test("devices: the selected one marked, restricted ones noted", () => {
  expect(devicesLines(view(), plain, "unicode")).toEqual([
    "Spotify source: on · Spotify Connect",
    "  * Kitchen  Speaker · active · wv plays here",
    "    Work PC  Computer · restricted: refuses remote control",
  ]);
});

test("when Spotify can't play it says why; an off source has no problem to report", () => {
  expect(
    devicesLines(view({ devices: [], problem: "no Spotify device online" }), plain, "unicode"),
  ).toEqual([
    "Spotify source: on · Spotify Connect",
    "  No Spotify devices online",
    "⚠ Spotify can't play: no Spotify device online",
    "  YouTube Music plays meanwhile",
  ]);
  expect(
    devicesLines(view({ enabled: false, devices: [], problem: null }), plain, "ascii"),
  ).toEqual([
    "Spotify source: off · turn on (needs Premium): wv config set sources.spotify.enabled true",
    "  No Spotify devices online",
  ]);
});

async function run(json: boolean, seed: (s: FakeState) => void): Promise<string> {
  fake = await startFakeDaemon({ seed });
  let stdout = "";
  const globals = {
    json,
    color: "never" as const,
    quiet: false,
    verbose: false,
    noDaemon: true,
    socket: fake.socket,
  };
  const ctx: CliContext = {
    globals,
    out: createOut(globals, {
      stdout: { write: (s: string) => (stdout += s) },
      stderr: { write: () => true },
      env: {},
    }),
    paths: resolvePaths({ env: { HOME: "/nonexistent" } }),
    env: {},
    config: async () => defaultConfig,
  };
  await runCommand(devices(ctx), { rawArgs: [] });
  return stdout;
}

test("wv devices asks the daemon; --json is the view as is", async () => {
  const seed = (s: FakeState) => {
    s.config.sources.spotify.enabled = true;
    s.config.sources.spotify.device = "Work PC";
    s.spotify = { problem: "Work PC refuses remote control", devices: [KITCHEN, WORK] };
  };
  const text = await run(false, seed);
  expect(text).toContain(
    "  * Work PC  Computer · restricted: refuses remote control · wv plays here\n",
  );
  expect(text).toContain("Spotify can't play: Work PC refuses remote control\n");
  fake?.close();

  const doc = JSON.parse(await run(true, seed));
  expect(doc).toEqual({
    v: 1,
    enabled: true,
    engine: "spotify-connect",
    problem: "Work PC refuses remote control",
    devices: [
      { ...KITCHEN, selected: false },
      { ...WORK, selected: true },
    ],
  });
});

test("wv status names Spotify and its engine; no codec line for it", () => {
  const snap = (engine: PlayerSnapshot["engine"]): PlayerSnapshot => ({
    status: "playing",
    track: {
      id: 1,
      title: "Song",
      artists: ["Artist"],
      album: null,
      year: null,
      durationMs: 200_000,
      source: "spotify",
      path: null,
      services: ["spotify"],
      local: false,
      liked: [],
      confidence: null,
    },
    positionMs: 0,
    durationMs: 200_000,
    volume: 40,
    muted: false,
    shuffle: false,
    repeat: "off",
    index: 0,
    queueLength: 1,
    engine,
    sampledAt: Date.now(),
    stream: { codec: null, bitrateKbps: null },
  });
  expect(statusLines(snap("spotify-connect"), plain, "ascii")[0]).toBe(
    "> Song — Artist · Spotify Connect",
  );
  expect(statusLines(snap("librespot"), plain, "ascii")[0]).toBe(
    "> Song — Artist · Spotify via librespot",
  );
});
