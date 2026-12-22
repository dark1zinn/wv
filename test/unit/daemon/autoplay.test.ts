import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { Player, type PlayerOptions } from "../../../src/daemon/player.ts";
import { openDb } from "../../../src/db/index.ts";
import { upsertScannedFile } from "../../../src/db/repo/library.ts";
import { linksForTrack } from "../../../src/db/repo/links.ts";
import type { Notifications } from "../../../src/ipc/protocol.ts";
import type { ProviderTrack } from "../../../src/providers/types.ts";
import { FakeEngine } from "../../fakes/engine.ts";

function addLocal(db: Database, n: number): number {
  return upsertScannedFile(
    db,
    {
      path: `/music/${n}.opus`,
      size: 1000 + n,
      mtimeMs: 0,
      quickHash: `h${n}`,
      format: "opus",
      bitrate: 160_000,
      durationMs: 200_000,
      title: `Song ${n}`,
      artists: ["Artist"],
      album: "Album",
      albumArtist: "Artist",
      year: 2020,
      trackNo: n,
      discNo: 1,
      isrc: null,
      rgTrackGain: null,
    },
    0,
  );
}

/** Invented radio tracks: distinct titles and artists so the catalog never merges them. */
function radioTrack(n: number): ProviderTrack {
  return {
    provider: "ytmusic",
    id: `radio${String(n).padStart(6, "0")}`,
    title: `Radio Tune ${n}`,
    artists: [{ name: `Radio Band ${n}` }],
    durationMs: 180_000 + n * 1000,
    kind: "song",
  };
}

let db: Database;
let engine: FakeEngine;
let events: { topic: string; params: unknown }[];
let catalog: Catalog;
let ids: number[];
let enabled: boolean;
let radioCalls: { videoId: string; limit: number }[];
let radio: (videoId: string, limit: number) => Promise<ProviderTrack[]>;
/** Tracks with a YouTube Music video; the rest are local-only without a match. */
let videos: Map<number, string>;

function makePlayer(autoplay = true) {
  const opts: PlayerOptions = {
    db,
    log: nullLogger,
    playback: defaultConfig.playback,
    // Everything plays: radio tracks have no file, and resolution isn't what's tested here.
    resolver: {
      resolve: async (id) => ({
        item: { kind: "file", path: `/t/${id}` },
        source: "local",
        confidence: null,
        flagged: false,
      }),
      prefetch: () => {},
      invalidate: () => {},
      spotifyFailed: () => {},
      spotifyPlays: () => {},
      stream: () => Promise.reject(new Error("no previews here")),
    },
    catalog,
    engineFactory: () => engine,
    emit: <T extends keyof Notifications>(topic: T, params: Notifications[T]) =>
      void events.push({ topic, params }),
    rng: () => 0,
    autoplay: autoplay
      ? {
          enabled: () => enabled,
          radio: {
            radio: (videoId, limit) => {
              radioCalls.push({ videoId, limit });
              return radio(videoId, limit);
            },
          },
          // Like the daemon's: the track's YouTube Music link, else a "match" for the known local tracks.
          videoFor: async (trackId) =>
            linksForTrack(db, trackId, "ytmusic")[0]?.externalId ?? videos.get(trackId) ?? null,
          importTrack: (t) => catalog.importTrack(t),
        }
      : null,
  };
  return new Player(opts);
}

/** Let the background radio computation and fire-and-forget handlers settle (all fakes resolve at once). */
const settle = () => Bun.sleep(0);

function toasts(): string[] {
  return events.flatMap((e) =>
    e.topic === "toast" && e.params && typeof e.params === "object" && "text" in e.params
      ? [String(e.params.text)]
      : [],
  );
}

beforeEach(() => {
  db = openDb(":memory:", { log: nullLogger });
  engine = new FakeEngine();
  events = [];
  catalog = new Catalog({ db, log: nullLogger, ytmusic: null });
  ids = [1, 2, 3, 4, 5].map((n) => addLocal(db, n));
  enabled = true;
  radioCalls = [];
  radio = async (_v, limit) => Array.from({ length: limit }, (_, i) => radioTrack(i + 1));
  videos = new Map(ids.map((id) => [id, `vid${String(id).padStart(8, "0")}`]));
});

describe("autoplay", () => {
  test("suggestions are computed only once two or fewer items follow the current one", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids });
    await settle();
    expect(radioCalls).toHaveLength(0);
    expect(p.queueView().autoplay).toEqual({ enabled: true, source: null, items: [] });

    await p.next();
    await p.next(); // index 2 of 5: two items left
    await settle();
    expect(radioCalls).toEqual([{ videoId: videos.get(ids[4]!)!, limit: 25 }]);
    const view = p.queueView().autoplay;
    expect(view.source).toBe("YT Music radio");
    expect(view.items.map((x) => x.track.title)).toEqual([
      "Radio Tune 1",
      "Radio Tune 2",
      "Radio Tune 3",
      "Radio Tune 4",
      "Radio Tune 5",
    ]);
    expect(view.items.map((x) => x.index)).toEqual([0, 1, 2, 3, 4]);
    // Clients learn about the new suggestions.
    expect(events.at(-1)?.topic).toBe("queue.changed");

    // Moving on within the same tail doesn't ask again.
    await p.next();
    await settle();
    expect(radioCalls).toHaveLength(1);
  });

  test("tracks already queued or recently played are not suggested, and excluded ones aren't imported", async () => {
    const queued = catalog.importTrack(radioTrack(1));
    const played = catalog.importTrack(radioTrack(2));
    db.run("INSERT INTO plays(track_id, started_at) VALUES (?, ?)", [played, 1]);
    radio = async () => [radioTrack(1), radioTrack(2), radioTrack(3), radioTrack(3), radioTrack(4)];
    const p = makePlayer();
    await p.play({ trackIds: [ids[0]!, queued, ids[1]!] });
    await settle();
    expect(p.queueView().autoplay.items.map((x) => x.track.title)).toEqual([
      "Radio Tune 3",
      "Radio Tune 4",
    ]);
  });

  test("the seed skips local-only tracks without a YouTube Music match", async () => {
    videos.delete(ids[2]!);
    const p = makePlayer();
    await p.play({ trackIds: ids.slice(0, 3) });
    await settle();
    expect(radioCalls.map((c) => c.videoId)).toEqual([videos.get(ids[1]!)!]);
  });

  test("at the end of the queue the suggestions are appended as one undo step and playback continues", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids.slice(0, 2), startIndex: 1 });
    await settle();
    const suggested = p.queueView().autoplay.items.map((x) => x.track.id);
    expect(suggested).toHaveLength(5);

    engine.emit({ type: "ended" });
    await settle();
    const q = p.queueView();
    expect(q.items.map((x) => x.track.id)).toEqual([ids[0]!, ids[1]!, ...suggested]);
    expect(q.index).toBe(2);
    expect(p.status()).toBe("playing");
    expect(engine.calls.at(-1)).toBe(`load /t/${suggested[0]}`);
    expect(toasts()).toContain("Autoplay: added 5 tracks from YT Music radio");
    // The appended batch is used up; the next one waits until the queue runs low again.
    expect(q.autoplay.items).toEqual([]);
    expect(radioCalls).toHaveLength(1);

    await p.queueUndo(false);
    expect(p.queueView().items.map((x) => x.track.title)).toEqual(["Song 1", "Song 2"]);
  });

  test("the next batch is computed once the appended tracks run low, seeded from the new end", async () => {
    const p = makePlayer();
    await p.play({ trackIds: [ids[0]!] });
    await settle();
    engine.emit({ type: "ended" });
    await settle();
    expect(radioCalls).toHaveLength(1);
    await p.next();
    await p.next();
    await settle();
    expect(p.queueView().items.at(-1)?.track.title).toBe("Radio Tune 5");
    expect(radioCalls.map((c) => c.videoId)).toEqual([videos.get(ids[0]!)!, radioTrack(5).id]);
  });

  test("disabled: nothing is fetched, nothing appended, playback stops at the end", async () => {
    enabled = false;
    const p = makePlayer();
    await p.play({ trackIds: ids.slice(0, 2), startIndex: 1 });
    await settle();
    expect(radioCalls).toHaveLength(0);
    expect(p.queueView().autoplay).toEqual({ enabled: false, source: null, items: [] });
    engine.emit({ type: "ended" });
    await settle();
    expect(p.status()).toBe("stopped");
    expect(p.queueView().items).toHaveLength(2);
  });

  test("turning autoplay off at runtime drops ready suggestions", async () => {
    const p = makePlayer();
    await p.play({ trackIds: ids.slice(0, 2), startIndex: 1 });
    await settle();
    expect(p.queueView().autoplay.items).toHaveLength(5);
    enabled = false;
    p.refreshAutoplay();
    expect(p.queueView().autoplay.items).toEqual([]);
    engine.emit({ type: "ended" });
    await settle();
    expect(p.status()).toBe("stopped");
  });

  test("repeat all never needs suggestions", async () => {
    const p = makePlayer();
    await p.repeat({ mode: "all" });
    await p.play({ trackIds: ids.slice(0, 2) });
    await settle();
    expect(radioCalls).toHaveLength(0);
  });

  test("a radio failure only stops playback at the end, as without autoplay", async () => {
    radio = () => Promise.reject(new Error("network down"));
    const p = makePlayer();
    await p.play({ trackIds: ids.slice(0, 2), startIndex: 1 });
    await settle();
    expect(p.queueView().autoplay.items).toEqual([]);
    engine.emit({ type: "ended" });
    await settle();
    expect(p.status()).toBe("stopped");
    expect(engine.calls.at(-1)).toBe("unload");
    expect(p.queueView().items).toHaveLength(2);
  });

  test("a queue edit while the radio loads makes the stale result give way", async () => {
    const slow = Promise.withResolvers<ProviderTrack[]>();
    radio = () => slow.promise;
    const p = makePlayer();
    await p.play({ trackIds: ids.slice(0, 2) });
    await settle();
    radio = async () => [radioTrack(9)];
    await p.queueAdd({ trackIds: [ids[2]!], position: "end" });
    slow.resolve([radioTrack(1)]);
    await settle();
    expect(radioCalls.map((c) => c.videoId)).toEqual([videos.get(ids[1]!)!, videos.get(ids[2]!)!]);
    expect(p.queueView().autoplay.items.map((x) => x.track.title)).toEqual(["Radio Tune 9"]);
  });

  test("without autoplay wiring the view says disabled", () => {
    expect(makePlayer(false).queueView().autoplay).toEqual({
      enabled: false,
      source: null,
      items: [],
    });
  });
});
