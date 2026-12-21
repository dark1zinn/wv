import { expect, test } from "bun:test";
import { CliError } from "../../../src/cli/exit.ts";
import {
  confirmHint,
  groupBadge,
  groupResultLines,
  issueTable,
  matchGroups,
  matchPlaylistOrGroup,
  parseLinkMode,
  planLines,
} from "../../../src/cli/groups.ts";
import { createOut } from "../../../src/cli/output.ts";
import type {
  GroupPlanView,
  GroupView,
  PlaylistView,
  TrackInfo,
} from "../../../src/ipc/protocol.ts";

const out = createOut(
  { json: false, color: "never", quiet: false, verbose: false, noDaemon: false },
  { stdout: { write: () => true }, stderr: { write: () => true }, env: {} },
);

function pl(id: number, name: string, service: PlaylistView["service"]): PlaylistView {
  return {
    id,
    service,
    externalId: `x${id}`,
    name,
    owner: null,
    writable: true,
    trackCount: 3,
    itemCount: 3,
    syncedAt: 1,
    issues: 0,
  };
}

function group(id: number, name: string, members: PlaylistView[]): GroupView {
  return {
    id,
    name,
    mode: "mirror",
    primary: null,
    members,
    confirmed: false,
    baseAt: null,
    trackCount: 4,
  };
}

function track(title: string): TrackInfo {
  return {
    id: 1,
    title,
    artists: ["Artist"],
    album: null,
    year: null,
    durationMs: 1000,
    source: "ytmusic",
    path: null,
    services: ["ytmusic"],
    local: false,
    liked: [],
    confidence: null,
  };
}

const chillS = pl(1, "Chill", "spotify");
const chillY = pl(2, "Chill", "ytmusic");
const chillOut = pl(3, "Chill Out", "spotify");
const chill = group(10, "Chill", [chillY, chillS]);

test("link modes: mirror/view alone, a service sets the primary, push needs one", () => {
  expect(parseLinkMode("mirror")).toEqual({ mode: "mirror" });
  expect(parseLinkMode("view")).toEqual({ mode: "view" });
  expect(parseLinkMode("push:spotify")).toEqual({ mode: "push", primary: "spotify" });
  expect(parseLinkMode("mirror:ytmusic")).toEqual({ mode: "mirror", primary: "ytmusic" });
  for (const bad of ["push", "push:deezer", "view:spotify", "sync", "push:spotify:x"])
    expect(() => parseLinkMode(bad)).toThrow(CliError);
});

test("a group wins over its own members, other matches stay ambiguous", () => {
  expect(matchPlaylistOrGroup([chillS, chillY, chillOut], [chill], "chill")).toEqual([
    { group: chill },
  ]);
  // Prefix tier: the group's members and "Chill Out" all match; only the members fold into the group.
  expect(matchPlaylistOrGroup([chillS, chillY, chillOut], [chill], "chi")).toEqual([
    { group: chill },
    { playlist: chillOut },
  ]);
  // --source: groups aren't candidates, so one member is reachable.
  expect(matchPlaylistOrGroup([chillS], [], "chill")).toEqual([{ playlist: chillS }]);
});

test("groups match by their name or a member playlist's name", () => {
  const renamed = group(11, "Evening", [pl(4, "Dinner", "spotify"), pl(5, "Supper", "ytmusic")]);
  expect(matchGroups([chill, renamed], "supper")).toEqual([renamed]);
  expect(matchGroups([chill, renamed], "evening")).toEqual([renamed]);
  expect(matchGroups([chill, renamed], "nope")).toEqual([]);
});

test("group badges follow the service order, not the member order", () => {
  expect(groupBadge(chill)).toBe("S+Y");
});

const plan: GroupPlanView = {
  groupId: 10,
  name: "Chill",
  mode: "mirror",
  empty: false,
  sides: [
    {
      service: "ytmusic",
      playlistId: 2,
      playlistName: "Chill",
      add: [track("New")],
      remove: [track("Old")],
      unresolved: [
        { track: track("Rare"), reason: "unmatched" },
        { track: track("Close"), reason: "low_confidence", score: 0.7 },
      ],
    },
  ],
};

test("plans list adds, removes and unresolved tracks per side with counts", () => {
  expect(planLines(plan, out)).toEqual([
    "Chill  mirror",
    "  Y ytmusic: Chill",
    "    + New — Artist",
    "    - Old — Artist",
    "    ? Rare — Artist (unmatched)",
    "    ? Close — Artist (low confidence 0.7)",
    "    1 to add, 1 to remove, 2 unresolved",
  ]);
  expect(planLines({ ...plan, empty: true }, out)).toEqual(["Chill  mirror  nothing to change"]);
});

test("group results: applied counts, unconfirmed hint, dry-run plan, errors", () => {
  const base = { groupId: 10, name: "Chill", plan, applied: false };
  expect(groupResultLines({ ...base, applied: true }, out)).toEqual([
    "Chill: applied ytmusic +1 -1, 2 unresolved tracks (wv sync issues)",
  ]);
  expect(groupResultLines({ ...base, skipped: "unconfirmed" }, out)[0]).toBe(
    "Chill: skipped (waiting for confirmation); run wv sync --playlist Chill --confirm",
  );
  expect(groupResultLines(base, out).slice(0, 2)).toEqual(["Chill: plan", "  Y ytmusic: Chill"]);
  expect(groupResultLines({ ...base, plan: null, error: "quota" }, out)).toEqual([
    "Chill: error: quota",
  ]);
});

test("confirm hints quote names for the shell", () => {
  expect(confirmHint("Road trip '24")).toBe(`wv sync --playlist 'Road trip '\\''24' --confirm`);
});

test("the issue table aligns columns", () => {
  const lines = issueTable([
    {
      id: 7,
      kind: "low_confidence",
      service: "ytmusic",
      track: track("Close"),
      playlist: { id: 2, name: "Chill" },
      detail: "0.61",
      createdAt: 1,
    },
    {
      id: 12,
      kind: "quota",
      service: null,
      track: null,
      playlist: null,
      detail: null,
      createdAt: 1,
    },
  ]);
  expect(lines).toEqual([
    "ID  KIND            SERVICE  TRACK           PLAYLIST  DETAIL",
    "7   low confidence  ytmusic  Close — Artist  Chill     0.61",
    "12  quota           -        -               -",
  ]);
});
