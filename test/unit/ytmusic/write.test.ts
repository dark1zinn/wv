import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ProviderError } from "../../../src/providers/errors.ts";
import { createYtMusicClient, type YtMusicClient } from "../../../src/providers/ytmusic/client.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";
import { FIXTURE_DIR, inputUrl, loadFixtures } from "../../fixtures/ytm/replay.ts";

// Scrubbed answers recorded from a throwaway private playlist: create, add, remove, like, unlike, and the playlist's
// rows (fakeVid0001 twice, fakeVid0002, fakeVid0003).
const writes = loadFixtures(join(FIXTURE_DIR, "writes"));
const NO_LIMIT = { requests: 1000, windowMs: 1, jitterMs: 0 };
const PLAYLIST = "PLfake1xxxxxx";
const ROWS = {
  first: { id: "fakeVid0001", itemId: "FAKESET000000002" },
  second: { id: "fakeVid0002", itemId: "FAKESET000000005" },
  third: { id: "fakeVid0003", itemId: "FAKESET000000008" },
  duplicate: { id: "fakeVid0001", itemId: "FAKESET000000011" },
};
const COOKIES: Cookie[] = [
  {
    name: "SAPISID",
    value: "fake-sapisid",
    domain: ".youtube.com",
    path: "/",
    expires: 0,
    secure: true,
    httpOnly: false,
  },
];
const SIGNED_OUT = {
  responseContext: {
    serviceTrackingParams: [{ service: "GFEEDBACK", params: [{ key: "logged_in", value: "0" }] }],
  },
};

interface Sent {
  endpoint: string;
  body: Record<string, unknown>;
}

function recorded(key: string): unknown {
  const ex = writes.get(key);
  if (!ex) throw new Error(`no fixture ${key}`);
  return ex.body;
}

/** Serves the recorded write answers by endpoint; `answer` overrides one endpoint. */
function writeClient(answer: Record<string, () => Response> = {}): {
  client: YtMusicClient;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const json = (body: unknown) => Response.json(body);
  const defaults: Record<string, (body: Record<string, unknown>) => Response> = {
    "playlist/create": () => json(recorded("create")),
    "browse/edit_playlist": (body) => {
      const actions = body.actions as { action: string }[];
      return json(recorded(actions[0]?.action === "ACTION_ADD_VIDEO" ? "edit-add" : "edit-remove"));
    },
    "like/like": () => json(recorded("like")),
    "like/removelike": () => json(recorded("removelike")),
    browse: () => json(recorded("playlist-rows")),
  };
  const client = createYtMusicClient({
    rateLimit: NO_LIMIT,
    cookies: COOKIES,
    fetch: async (input, init) => {
      const endpoint = new URL(inputUrl(input)).pathname.replace(/^\/youtubei\/v1\//, "");
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >;
      delete body.context;
      sent.push({ endpoint, body });
      const custom = answer[endpoint];
      if (custom) return custom();
      const serve = defaults[endpoint];
      if (!serve) throw new Error(`unexpected request ${endpoint}`);
      return serve(body);
    },
  });
  return { client, sent };
}

async function providerError(p: Promise<unknown>): Promise<ProviderError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(err instanceof ProviderError))
    throw new Error(`expected ProviderError, got ${String(err)}`);
  return err;
}

const edits = (sent: Sent[]) => sent.filter((s) => s.endpoint === "browse/edit_playlist");

describe("createPlaylist", () => {
  test("creates an empty PRIVATE playlist and returns its id", async () => {
    const { client, sent } = writeClient();
    expect(await client.createPlaylist("wv sync test", { description: "made by wv" })).toBe(
      PLAYLIST,
    );
    expect(sent).toEqual([
      {
        endpoint: "playlist/create",
        body: {
          title: "wv sync test",
          description: "made by wv",
          privacyStatus: "PRIVATE",
          videoIds: [],
          isAudioOnly: true,
        },
      },
    ]);
  });

  test("an answer without a playlist id is a parse error", async () => {
    const { client } = writeClient({ "playlist/create": () => Response.json({}) });
    expect((await providerError(client.createPlaylist("x"))).kind).toBe("parse");
  });
});

describe("playlistAdd", () => {
  test("appends in order in one edit, keeping duplicates", async () => {
    const { client, sent } = writeClient();
    await client.playlistAdd(`VL${PLAYLIST}`, ["fakeVid0001", "fakeVid0002", "fakeVid0001"]);
    expect(sent).toEqual([
      {
        endpoint: "browse/edit_playlist",
        body: {
          playlistId: PLAYLIST,
          actions: ["fakeVid0001", "fakeVid0002", "fakeVid0001"].map((addedVideoId) => ({
            action: "ACTION_ADD_VIDEO",
            addedVideoId,
            dedupeOption: "DEDUPE_OPTION_SKIP",
          })),
          isAudioOnly: true,
        },
      },
    ]);
  });

  test("large adds go in batches of 50, in order", async () => {
    const { client, sent } = writeClient();
    const ids = Array.from({ length: 60 }, (_, i) => `fakeVid${String(i).padStart(4, "0")}`);
    await client.playlistAdd(PLAYLIST, ids);
    const batches = edits(sent).map((s) =>
      (s.body.actions as { addedVideoId: string }[]).map((a) => a.addedVideoId),
    );
    expect(batches.map((b) => b.length)).toEqual([50, 10]);
    expect(batches.flat()).toEqual(ids);
  });

  test("an edit YTM doesn't apply is an unavailable error", async () => {
    const { client } = writeClient({
      "browse/edit_playlist": () => Response.json({ status: "STATUS_FAILED" }),
    });
    const err = await providerError(client.playlistAdd(PLAYLIST, ["fakeVid0001"]));
    expect(err.kind).toBe("unavailable");
    expect(err.message).toContain("STATUS_FAILED");
  });

  test("HTTP 403 (not the account's playlist) is forbidden", async () => {
    const { client } = writeClient({
      "browse/edit_playlist": () => new Response("{}", { status: 403 }),
    });
    expect(await providerError(client.playlistAdd(PLAYLIST, ["fakeVid0001"]))).toMatchObject({
      kind: "forbidden",
      status: 403,
    });
  });
});

describe("playlistRemove", () => {
  test("removes one row by setVideoId, leaving the track's other row", async () => {
    const { client, sent } = writeClient();
    await client.playlistRemove(PLAYLIST, [ROWS.duplicate]);
    expect(sent[0]).toMatchObject({ endpoint: "browse", body: { browseId: `VL${PLAYLIST}` } });
    expect(edits(sent)).toEqual([
      {
        endpoint: "browse/edit_playlist",
        body: {
          playlistId: PLAYLIST,
          actions: [
            {
              action: "ACTION_REMOVE_VIDEO",
              setVideoId: ROWS.duplicate.itemId,
              removedVideoId: ROWS.duplicate.id,
            },
          ],
          isAudioOnly: true,
        },
      },
    ]);
  });

  test("without an itemId every row of the track goes", async () => {
    const { client, sent } = writeClient();
    await client.playlistRemove(PLAYLIST, [{ id: "fakeVid0001" }, ROWS.third]);
    expect(edits(sent)[0]?.body.actions).toEqual(
      [ROWS.first, ROWS.third, ROWS.duplicate].map((r) => ({
        action: "ACTION_REMOVE_VIDEO",
        setVideoId: r.itemId,
        removedVideoId: r.id,
      })),
    );
  });

  test("rows already gone are skipped (YTM fails a whole edit on them)", async () => {
    const { client, sent } = writeClient();
    await client.playlistRemove(PLAYLIST, [
      { id: "fakeVid0002", itemId: "FAKESET000000099" },
      { id: "fakeVid0099" },
    ]);
    expect(edits(sent)).toEqual([]);
  });

  test("a playlist YTM doesn't have is an unavailable error", async () => {
    const { client, sent } = writeClient({ browse: () => new Response("{}", { status: 404 }) });
    expect((await providerError(client.playlistRemove(PLAYLIST, [ROWS.first]))).kind).toBe(
      "unavailable",
    );
    expect(edits(sent)).toEqual([]);
  });
});

describe("setLiked", () => {
  test("likes each video with its own request", async () => {
    const { client, sent } = writeClient();
    await client.setLiked(["fakeVid0001", "fakeVid0002"], true);
    expect(sent).toEqual([
      { endpoint: "like/like", body: { target: { videoId: "fakeVid0001" }, isAudioOnly: true } },
      { endpoint: "like/like", body: { target: { videoId: "fakeVid0002" }, isAudioOnly: true } },
    ]);
  });

  test("unlikes with removelike", async () => {
    const { client, sent } = writeClient();
    await client.setLiked(["fakeVid0002"], false);
    expect(sent).toEqual([
      {
        endpoint: "like/removelike",
        body: { target: { videoId: "fakeVid0002" }, isAudioOnly: true },
      },
    ]);
  });

  test("a signed-out answer stops at the first video with an auth error", async () => {
    const { client, sent } = writeClient({ "like/like": () => Response.json(SIGNED_OUT) });
    expect((await providerError(client.setLiked(["fakeVid0001", "fakeVid0002"], true))).kind).toBe(
      "auth",
    );
    expect(sent).toHaveLength(1);
  });
});

describe("without a login", () => {
  test("writes are auth errors and touch no network", async () => {
    const anon = createYtMusicClient({
      rateLimit: NO_LIMIT,
      fetch: () => {
        throw new Error("network used");
      },
    });
    for (const call of [
      anon.setLiked(["fakeVid0001"], true),
      anon.playlistAdd(PLAYLIST, ["fakeVid0001"]),
      anon.playlistRemove(PLAYLIST, [ROWS.first]),
      anon.createPlaylist("x"),
    ]) {
      expect((await providerError(call)).kind).toBe("auth");
    }
  });
});

test("empty writes send nothing", async () => {
  const { client, sent } = writeClient();
  await client.setLiked([], true);
  await client.playlistAdd(PLAYLIST, []);
  await client.playlistRemove(PLAYLIST, []);
  expect(sent).toEqual([]);
});
