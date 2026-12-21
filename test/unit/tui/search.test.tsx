import { afterEach, describe, expect, test } from "bun:test";
import type { TestRendererSetup } from "@opentui/core/testing";
import { DEBOUNCE_MS, searchState } from "../../../src/tui/views/search.ts";
import type { Row } from "../../../src/tui/views/types.ts";
import type { FakeDaemonOptions } from "../../fakes/daemon.ts";
import { type Harness, renderFrame, storeWithFake } from "./helpers.tsx";

/** Search (DemoSpec §3.2, §7.8): instant local results, debounced provider search, stale replies, filters, recents. */

let h: Harness | undefined;
let t: TestRendererSetup | undefined;
afterEach(() => {
  t?.renderer.destroy();
  t = undefined;
  h?.close();
  h = undefined;
});

const searches = (hh: Harness, provider: "local" | "ytmusic") =>
  hh.fake.calls
    .filter((c) => c.method === "library.search")
    .map((c) => c.params as { q: string; providers: string[] })
    .filter((p) => p.providers.includes(provider))
    .map((p) => p.q);
const label = (r: Row) =>
  r.type === "header"
    ? `# ${r.text}`
    : r.type === "track"
      ? r.track.title
      : r.type === "item"
        ? r.segs.map((s) => s.text).join("")
        : "…";

async function searchFor(q: string, seed?: FakeDaemonOptions["seed"]) {
  h = await storeWithFake({ seed });
  const s = h.store;
  s.goView({ id: "search", arg: "" });
  for (const k of q) s.key(k);
  await s.idle();
  return { hh: h, s };
}

async function settle(hh: Harness) {
  hh.clock.advance(DEBOUNCE_MS);
  await hh.store.idle();
}

describe("query", () => {
  test("local results per keystroke; one provider search after 150 ms without typing", async () => {
    const { hh, s } = await searchFor("har");
    expect(s.mode).toBe("INSERT");
    expect(searches(hh, "local")).toEqual(["h", "ha", "har"]);
    expect(searches(hh, "ytmusic")).toEqual([]);
    // Local results are in; the provider part is still pending.
    expect(s.rows().map(label).at(-1)).toBe("# searching…");
    expect(s.rows().map(label)).toContain("Harbor Lights at 4AM");
    hh.clock.advance(DEBOUNCE_MS - 1);
    expect(searches(hh, "ytmusic")).toEqual([]);
    s.key("b");
    hh.clock.advance(DEBOUNCE_MS - 1);
    expect(searches(hh, "ytmusic")).toEqual([]);
    hh.clock.advance(1);
    await s.idle();
    expect(searches(hh, "ytmusic")).toEqual(["harb"]);
    const rows = s.rows().map(label);
    expect(rows).not.toContain("# searching…");
    expect(rows).toContain("Harbor Lights at 4AM (Live Session)");
    expect(rows).toContain("▣ Lumen Harbor — Tidal Memory (Deluxe) · YT Music");
    expect(s.view().crumb(s.ctx())).toEqual(["Search", "“harb”"]);
    expect(s.view().foot!(s.ctx())).toBe("local results instantly · providers after 150 ms");
  });

  test("replies to an older query are dropped (local and provider)", async () => {
    const { hh, s } = await searchFor("", (st) => {
      st.searchDelay = (p) => (p.q === "tidal" ? 120 : 0);
    });
    for (const k of "tidal") s.key(k);
    hh.clock.advance(DEBOUNCE_MS); // the slow provider search for "tidal" is in flight
    s.key("C-u");
    for (const k of "neon") s.key(k);
    await settle(hh);
    expect(searches(hh, "ytmusic")).toEqual(["tidal", "neon"]);
    const rows = s.rows().map(label);
    expect(rows).toContain("Neon Monsoon");
    expect(rows).toContain("Neon Monsoon (Live Session)");
    expect(rows.filter((r) => r.includes("Tidal"))).toEqual([]);
  });

  test("no results names the sources searched", async () => {
    const { hh, s } = await searchFor("zzqx");
    expect(s.view().empty!(s.ctx())).toBe("searching…");
    await settle(hh);
    expect(s.rows()).toEqual([]);
    expect(s.view().empty!(s.ctx())).toBe(
      "No results for “zzqx” — providers searched: YT Music, local",
    );
  });

  test("a preset query (palette recent search) runs on open", async () => {
    h = await storeWithFake();
    h.store.goView({ id: "search", arg: "velvet" });
    await h.store.idle();
    expect(searchState(h.store).q).toBe("velvet");
    expect(searches(h, "local")).toEqual(["velvet"]);
  });
});

describe("filters", () => {
  test("Tab cycles the result type; S-Tab the track source", async () => {
    const { hh, s } = await searchFor("o");
    await settle(hh);
    const headers = () => s.rows().flatMap((r) => (r.type === "header" ? [r.text] : []));
    // All caps each group (12 tracks, 4 of the rest); a single type shows everything.
    expect(headers()).toEqual(["Tracks · 12", "Albums", "Artists", "Playlists"]);
    const groupSize = (name: string) => {
      const rows = s.rows();
      const at = rows.findIndex((r) => r.type === "header" && r.text === name);
      const end = rows.findIndex((r, i) => i > at && r.type === "header");
      return (end < 0 ? rows.length : end) - at - 1;
    };
    expect([groupSize("Albums"), groupSize("Artists")]).toEqual([4, 4]);
    s.key("Tab");
    expect(s.rows().length - 1).toBeGreaterThan(12);
    expect(headers()).toEqual([`Tracks · ${s.rows().length - 1}`]);
    s.key("C-u");
    for (const k of "harbor") s.key(k);
    await settle(hh);
    s.key("Tab");
    expect(s.rows().map(label)).toEqual([
      "# Albums",
      "▣ Tidal Memory — Lumen Harbor",
      "▣ Lumen Harbor — Tidal Memory (Deluxe) · YT Music",
    ]);
    s.key("Tab");
    s.key("Tab");
    expect(headers()).toEqual([]);
    s.key("Tab"); // back to All

    const tracks = () => s.rows().flatMap((r) => (r.type === "track" ? [r.track] : []));
    s.key("S-Tab"); // Spotify: catalog tracks linked on Spotify
    expect(tracks().length).toBeGreaterThan(0);
    expect(tracks().every((x) => x.id > 0 && x.services.includes("spotify"))).toBe(true);
    s.key("S-Tab"); // YT Music: provider hits and catalog tracks on YT Music
    expect(tracks().some((x) => x.id < 0)).toBe(true);
    expect(tracks().every((x) => x.services.includes("ytmusic"))).toBe(true);
    s.key("S-Tab"); // Local files
    expect(tracks().every((x) => x.local)).toBe(true);
    // The source narrows tracks only.
    expect(headers()).toContain("Albums");
  });

  test("playlists match by name from the store", async () => {
    const { s } = await searchFor("night");
    expect(s.rows().map(label)).toContain("· Night Drive  [S+Y]");
  });

  test("the source chips show only when the pane is wider than 70 columns", async () => {
    h = await storeWithFake({ width: 140, height: 40 });
    h.store.goView({ id: "search", arg: "" });
    t = await renderFrame(h.store, 140, 40);
    // 76 columns: the chips take the row under the tabs.
    const wide = t.captureCharFrame().split("\n");
    const tabs = wide.findIndex((l) => l.includes("[All]  Tracks   Albums   Artists   Playlists"));
    expect(wide[tabs + 1]).toContain("Source: [All]  Spotify   YT Music   Local");
    t.renderer.destroy();
    t = await renderFrame(h.store, 120, 36);
    const frame = t.captureCharFrame();
    expect(frame).toContain("[All]  Tracks   Albums   Artists   Playlists");
    expect(frame).not.toContain("Source:");
    expect(frame).toContain("⌕ ▏");
  });
});

describe("recent searches", () => {
  test("Enter keeps the query as a recent search; the empty query lists them; Enter refills", async () => {
    const { hh, s } = await searchFor("neon");
    s.key("Enter");
    expect(s.mode).toBe("NORMAL");
    expect(s.ui.recentSearches).toEqual(["neon"]);
    await s.idle();
    expect(hh.fake.state.ui.get("ui.recent_searches")).toEqual(["neon"]);
    s.key("/");
    s.key("C-u");
    expect(s.rows().map(label)).toEqual(["# Recent searches", "⌕  neon"]);
    expect(s.view().foot!(s.ctx())).toBe("type to search everything");
    s.key("Esc");
    s.key("Enter");
    expect(searchState(s).q).toBe("neon");
    await s.idle();
    expect(s.rows().map(label)).toContain("Neon Monsoon");
  });
});

describe("open", () => {
  test("a catalog track plays the catalog hits from it", async () => {
    const { hh, s } = await searchFor("harbor");
    await settle(hh);
    s.key("Enter"); // leave INSERT
    s.key("Down");
    s.key("Enter");
    await s.idle();
    const ids = s.rows().flatMap((r) => (r.type === "track" && r.track.id > 0 ? [r.track.id] : []));
    expect(hh.fake.calls.find((c) => c.method === "player.play")?.params).toEqual({
      trackIds: ids,
      startIndex: 1,
    });
    expect(s.toasts.at(-1)?.text).toBe("Playing from Search › “harbor”");
  });

  test("a provider track plays by ref; a provider album queues with a; a catalog album opens", async () => {
    const { hh, s } = await searchFor("harbor");
    await settle(hh);
    s.key("Enter");
    const go = (text: string) => {
      s.cursor().cur = s.rows().findIndex((r) => label(r) === text);
    };
    go("Harbor Lights at 4AM (Live Session)");
    s.key("Enter");
    await s.idle();
    expect(hh.fake.calls.find((c) => c.method === "player.play")?.params).toEqual({
      target: { ref: "ytmusic:track:live2" },
    });
    // Like on a provider hit warns instead of sending a bogus id.
    s.key("L");
    expect(s.toasts.at(-1)).toMatchObject({ level: "warn" });
    expect(hh.fake.calls.some((c) => c.method === "library.like")).toBe(false);

    go("▣ Lumen Harbor — Tidal Memory (Deluxe) · YT Music");
    s.key("a");
    await s.idle();
    expect(hh.fake.calls.find((c) => c.method === "queue.add")?.params).toEqual({
      target: { ref: "ytmusic:album:deluxe1" },
      position: "end",
    });
    expect(s.toasts.at(-1)?.text).toBe("Added to queue: Lumen Harbor — Tidal Memory (Deluxe)");

    go("▣ Tidal Memory — Lumen Harbor");
    s.key("Enter");
    await s.idle();
    expect(s.ui.view).toEqual({ id: "album", arg: "1" });
    expect(s.ui.recentSearches).toEqual(["harbor"]);
  });
});
