import { describe, expect, test } from "bun:test";
import { nullLogger } from "../../../src/core/log.ts";
import { Catalog } from "../../../src/daemon/catalog.ts";
import { LinkResolver } from "../../../src/daemon/sync/links.ts";
import { openDb } from "../../../src/db/index.ts";
import { mergeTracks, pinLink, splitTrack } from "../../../src/db/repo/canonical.ts";
import { createGroup, getGroup, openIssues, setGroupBase } from "../../../src/db/repo/groups.ts";
import { getTracks } from "../../../src/db/repo/library.ts";
import { linkByExternalId, linksForTrack } from "../../../src/db/repo/links.ts";
import { likedTrackIds, replaceLikes } from "../../../src/db/repo/playlists.ts";
import type { AccountProvider, ProviderTrack } from "../../../src/providers/types.ts";

function setup() {
  const db = openDb(":memory:", { log: nullLogger });
  const catalog = new Catalog({ db, log: nullLogger, ytmusic: null, now: () => 1 });
  return { db, catalog };
}

const t = (
  provider: "spotify" | "ytmusic",
  id: string,
  title: string,
  extra: Partial<ProviderTrack> = {},
) =>
  ({
    provider,
    id,
    title,
    artists: [{ name: "Artist" }],
    durationMs: 200_000,
    ...extra,
  }) as ProviderTrack;

describe("manual corrections", () => {
  test("merge moves links (as manual), likes and drops the duplicate", () => {
    const { db, catalog } = setup();
    const keep = catalog.importTrack(t("spotify", "sp1", "Song One"));
    const drop = catalog.importTrack(t("ytmusic", "yt1", "A Different Title Entirely"));
    expect(keep).not.toBe(drop);
    replaceLikes(db, "ytmusic", [{ trackId: drop, likedAt: 5 }]);
    mergeTracks(db, keep, drop);
    expect(getTracks(db, [drop])).toEqual([]);
    expect(linkByExternalId(db, "ytmusic", "yt1")).toEqual(
      expect.objectContaining({ trackId: keep, method: "manual" }),
    );
    expect(likedTrackIds(db, "ytmusic")).toEqual([keep]);
  });

  test("merge rewrites group bases, so the kept track counts as already agreed", () => {
    const { db, catalog } = setup();
    const keep = catalog.importTrack(t("spotify", "sp1", "Song One"));
    const drop = catalog.importTrack(t("ytmusic", "yt1", "A Different Title Entirely"));
    const other = catalog.importTrack(t("spotify", "sp2", "Song Two"));
    const g = createGroup(db, { name: "g", mode: "mirror", primary: null, members: [] });
    setGroupBase(db, g.id, [drop, other, keep], 7);
    mergeTracks(db, keep, drop);
    expect(getGroup(db, g.id)).toEqual(expect.objectContaining({ base: [keep, other], baseAt: 7 }));
  });

  test("split gives a service's links their own track", () => {
    const { db, catalog } = setup();
    const id = catalog.importTrack(t("spotify", "sp1", "Same Song", { isrc: "USX9P0000001" }));
    catalog.importTrack(t("ytmusic", "yt1", "Same Song"));
    expect(linksForTrack(db, id, "ytmusic")).toHaveLength(1);
    const fresh = splitTrack(db, id, "ytmusic", 2);
    expect(fresh).not.toBeNull();
    expect(linksForTrack(db, id, "ytmusic")).toEqual([]);
    expect(linkByExternalId(db, "ytmusic", "yt1")).toEqual(
      expect.objectContaining({ trackId: fresh, pinned: true }),
    );
    // A later automatic import can't move the pinned link back.
    catalog.importTrack(t("ytmusic", "yt1", "Same Song"));
    expect(linkByExternalId(db, "ytmusic", "yt1")?.trackId).toBe(fresh!);
  });

  test("pin moves a link to the chosen track for good", () => {
    const { db, catalog } = setup();
    const a = catalog.importTrack(t("spotify", "sp1", "First"));
    pinLink(db, a, "ytmusic", "ytX", 3);
    expect(linksForTrack(db, a, "ytmusic")[0]).toEqual(
      expect.objectContaining({ externalId: "ytX", method: "manual", pinned: true }),
    );
  });
});

function searcher(found: ProviderTrack[]): AccountProvider {
  const none = async () => ({ items: [], next: null });
  return {
    id: "spotify-api",
    service: "spotify",
    account: async () => ({ name: "x" }),
    myPlaylists: none,
    playlist: async () => null,
    playlistItems: none,
    likedTracks: none,
    setLiked: async () => {},
    playlistAdd: async () => {},
    playlistRemove: async () => {},
    searchTracks: async () => found,
  };
}

describe("LinkResolver", () => {
  test("the same ISRC on the service is a certain link", async () => {
    const { db, catalog } = setup();
    const id = catalog.importTrack(t("ytmusic", "yt1", "Song", { isrc: "GBAAA0000001" }));
    const links = new LinkResolver({ db, log: nullLogger });
    const r = await links.resolve(
      [id],
      "spotify",
      searcher([
        t("spotify", "spWRONG", "Song (Live)"),
        t("spotify", "spRIGHT", "Song", { isrc: "gbaaa0000001" }),
      ]),
      { playlistId: null, record: true },
    );
    expect(r[0]?.externalId).toBe("spRIGHT");
    expect(linkByExternalId(db, "spotify", "spRIGHT")).toEqual(
      expect.objectContaining({ trackId: id, method: "isrc" }),
    );
  });

  test("a weak candidate is low confidence: an issue when recording, nothing in a dry run", async () => {
    const { db, catalog } = setup();
    const id = catalog.importTrack(t("ytmusic", "yt1", "Song"));
    const links = new LinkResolver({ db, log: nullLogger });
    const weak = searcher([t("spotify", "sp9", "Song", { durationMs: 209_000 })]);
    const dry = await links.resolve([id], "spotify", weak, { playlistId: null, record: false });
    expect(dry[0]).toEqual(expect.objectContaining({ externalId: null, reason: "low_confidence" }));
    expect(openIssues(db)).toEqual([]);
    await links.resolve([id], "spotify", weak, { playlistId: null, record: true });
    expect(openIssues(db)).toEqual([
      expect.objectContaining({ kind: "low_confidence", trackId: id }),
    ]);
  });
});
