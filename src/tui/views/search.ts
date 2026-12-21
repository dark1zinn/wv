import type { SearchHitView, TrackInfo } from "../../ipc/protocol.ts";
import type { Params } from "../../ipc/schema.ts";
import { moveBy, playInContext } from "../store/actions.ts";
import { SERVICE_LABEL, type Store, sidebarPlaylists } from "../store/index.ts";
import { printable } from "../store/input.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { fuzzy } from "../text.ts";
import { albumGlyphColor } from "./albums.ts";
import { trackRow } from "./tracks.ts";
import type { Row, SelectableRow, TrackRow, ViewCtx, ViewDef, ViewRef } from "./types.ts";

/**
 * Search (DemoSpec §3.2, §7.8): the view owns INSERT. Each keystroke searches the local catalog at once
 * (`library.search {providers: ["local"]}`); YouTube Music answers after a 150 ms pause in typing. Replies for an older
 * query are dropped. Results group into Tracks, Albums, Artists and Playlists (the store's), narrowed by the type tabs
 * (Tab) and, for tracks, the source chips (S-Tab). Spotify isn't a search source: its chip keeps catalog tracks linked
 * on Spotify. An empty query lists recent searches.
 */

export const DEBOUNCE_MS = 150;
const TYPES = ["All", "Tracks", "Albums", "Artists", "Playlists"] as const;
const SOURCES = ["All", "Spotify", "YT Music", "Local"] as const;
/** Per-group caps on the All tab (DemoSpec §3.2); a single-type tab shows everything that came back. */
const CAPS = { track: 12, album: 4, artist: 4, playlist: 4 };
/** The schema's maximum: tracks share it with albums and artists, so keep room for those. */
const LIMIT = 100;

interface SearchState {
  q: string;
  /** Index into TYPES / SOURCES. */
  type: number;
  src: number;
  /** Bumped per query: replies carrying an older number are stale. */
  seq: number;
  /** Catalog hits for `q` (null until they arrive) and provider hits (null until they arrive or when none run). */
  local: SearchHitView[] | null;
  remote: SearchHitView[] | null;
  /** A provider search for `q` is waiting for the debounce or in flight. */
  pending: boolean;
  cancelTimer: (() => void) | null;
}

/** What a result row stands for. */
type RowData = { hit: SearchHitView } | { recent: string } | { playlist: ViewRef };

export const searchState = (s: Store): SearchState =>
  s.viewState<SearchState>("search", () => ({
    q: "",
    type: 0,
    src: 0,
    seq: 0,
    local: null,
    remote: null,
    pending: false,
    cancelTimer: null,
  }));

const ytEnabled = (s: Store) => s.d.providers.some((p) => p.service === "ytmusic" && p.enabled);

function resetCursor(s: Store): void {
  const c = s.cursor();
  c.cur = 0;
  c.top = 0;
  c.anchor = null;
}

/** Set the query: local results now, provider results after the debounce; earlier replies become stale. */
export function setQuery(s: Store, q: string): void {
  const st = searchState(s);
  st.q = q;
  const seq = ++st.seq;
  st.cancelTimer?.();
  st.cancelTimer = null;
  st.local = null;
  st.remote = null;
  st.pending = false;
  resetCursor(s);
  s.invalidate();
  const query = q.trim();
  if (!query) return;
  const search = (
    providers: Params<"library.search">["providers"],
    apply: (h: SearchHitView[]) => void,
  ) =>
    void s.call("library.search", { q: query, providers, limit: LIMIT }).then((r) => {
      if (seq !== st.seq) return;
      apply(r?.hits ?? []);
      s.invalidate();
    });
  search(["local"], (hits) => (st.local = hits));
  if (!ytEnabled(s)) return;
  st.pending = true;
  st.cancelTimer = s.setTimer(() => {
    st.cancelTimer = null;
    search(["ytmusic"], (hits) => {
      st.remote = hits;
      st.pending = false;
    });
  }, DEBOUNCE_MS);
}

/** The source chip's test for a track hit. */
function sourceOk(src: (typeof SOURCES)[number], h: SearchHitView): boolean {
  switch (src) {
    case "All":
      return true;
    case "Spotify":
      return h.info?.services.includes("spotify") ?? false;
    case "YT Music":
      return h.source === "ytmusic" || (h.info?.services.includes("ytmusic") ?? false);
    case "Local":
      return h.info?.local ?? false;
  }
}

/** A track hit as TrackInfo for the standard columns. Provider hits get a negative id (they aren't in the catalog). */
function hitTrack(h: SearchHitView, i: number): TrackInfo {
  if (h.info) return h.info;
  const t = h.track;
  return {
    id: h.id ?? -(i + 1),
    title: t?.title ?? h.label,
    artists: t?.artists ?? [],
    album: t?.album ?? null,
    year: t?.year ?? null,
    durationMs: t?.durationMs ?? 0,
    source: t?.source ?? "ytmusic",
    path: null,
    services: h.source === "ytmusic" ? ["ytmusic"] : [],
    local: h.id !== undefined && t?.source === "local",
    liked: [],
    confidence: null,
  };
}

const rowData = (r: SelectableRow | undefined): RowData | undefined =>
  r && (r.type === "item" || r.type === "track") ? (r.data as RowData | undefined) : undefined;

function resultRows(s: Store, st: SearchState): Row[] {
  const q = st.q.trim();
  const type = TYPES[st.type]!;
  const all = type === "All";
  const g = s.glyphs;
  const seen = new Set<string>();
  const hits = [...(st.local ?? []), ...(st.remote ?? [])]
    .filter((h) => {
      const key = h.id !== undefined ? `${h.kind}:${h.id}` : (h.ref ?? h.label);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((h, i) => ({ h, i }))
    .sort((a, b) => b.h.score - a.h.score || a.i - b.i)
    .map((x) => x.h);
  const rows: Row[] = [];
  const cap = (kind: keyof typeof CAPS) => (all ? CAPS[kind] : Number.MAX_SAFE_INTEGER);
  const suffix = (h: SearchHitView) => (h.source === "local" ? "" : ` · ${SERVICE_LABEL.ytmusic}`);

  if (all || type === "Tracks") {
    const src = SOURCES[st.src]!;
    const tracks = hits
      .filter((h) => h.kind === "track" && sourceOk(src, h))
      .slice(0, cap("track"));
    if (tracks.length) rows.push({ type: "header", text: `Tracks · ${tracks.length}` });
    tracks.forEach((h, i) => {
      const t = hitTrack(h, i);
      rows.push(
        trackRow(t, i + 1, {
          id: h.ref ?? `t${t.id}`,
          data: { hit: h } satisfies RowData,
          ...(t.id < 0 ? { playing: false } : {}),
        }),
      );
    });
  }
  for (const [kind, label, icon] of [
    ["album", "Albums", g.albums],
    ["artist", "Artists", g.artists],
  ] as const) {
    if (!all && type !== label) continue;
    const list = hits.filter((h) => h.kind === kind).slice(0, cap(kind));
    if (list.length) rows.push({ type: "header", text: label });
    for (const h of list)
      rows.push({
        type: "item",
        id: h.ref ?? `${kind}${h.id}`,
        match: h.label,
        data: { hit: h } satisfies RowData,
        segs: [
          {
            text: `${icon} `,
            fg:
              kind === "artist"
                ? "accent2"
                : h.id !== undefined
                  ? albumGlyphColor(s, h.id)
                  : "text_dim",
          },
          { text: h.label, bold: true },
          { text: suffix(h), fg: "text_dim" },
        ],
      });
  }
  if (all || type === "Playlists") {
    const list = sidebarPlaylists(s)
      .map((p) => ({ p, score: fuzzy(q, p.name) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, cap("playlist"));
    if (list.length) rows.push({ type: "header", text: "Playlists" });
    for (const { p } of list)
      rows.push({
        type: "item",
        id: `p${p.ref.arg}`,
        match: p.name,
        data: { playlist: p.ref } satisfies RowData,
        segs: [
          { text: `${g.dot} `, fg: "text_dim" },
          { text: p.name, bold: true },
          { text: `  [${p.badge}]`, fg: p.badge === "Y" ? "ytm" : "spot" },
        ],
      });
  }
  if (rows.length && (st.pending || st.local === null))
    rows.push({ type: "header", text: "searching…", style: "note" });
  return rows;
}

function recentRows(s: Store): Row[] {
  const recent = s.ui.recentSearches;
  if (!recent.length) return [];
  return [
    { type: "header", text: "Recent searches" },
    ...recent.map((q): Row => ({
      type: "item",
      id: `recent:${q}`,
      match: q,
      data: { recent: q } satisfies RowData,
      segs: [{ text: `${s.glyphs.search}  `, fg: "accent" }, { text: q }],
    })),
  ];
}

/** `a` / `A` on a selection with provider hits, albums or artists: queue each by target (DemoSpec §7.9). */
function queueTargets(s: Store, rows: SelectableRow[], next: boolean): void {
  type Target = NonNullable<Params<"queue.add">["target"]>;
  const parts: ({ target: Target } | { trackIds: number[] })[] = [];
  for (const r of rows) {
    const d = rowData(r);
    if (!d || !("hit" in d)) continue;
    const h = d.hit;
    if (h.kind === "track" && h.id !== undefined) {
      const last = parts.at(-1);
      if (last && "trackIds" in last) last.trackIds.push(h.id);
      else parts.push({ trackIds: [h.id] });
    } else if (h.id !== undefined) parts.push({ target: { kind: h.kind, id: h.id } });
    else if (h.ref) parts.push({ target: { ref: h.ref } });
  }
  if (!parts.length) return;
  // "next" inserts right after the current track, so the last part goes in first to keep the order.
  const order = next ? [...parts].reverse() : parts;
  void (async () => {
    for (const p of order) {
      const q = await s.call("queue.add", { ...p, position: next ? "next" : "end" });
      if (!q) return;
      s.setQueue(q);
    }
  })();
  const one = rowData(rows[0]);
  const what =
    rows.length === 1 && one && "hit" in one
      ? (one.hit.track?.title ?? one.hit.label)
      : `${rows.length} items`;
  s.toast(next ? `Playing next: ${what}` : `Added to queue: ${what}`);
}

/** Play a hit that isn't a catalog track: a provider track, album or artist (imported by the daemon on use). */
function playTarget(s: Store, h: SearchHitView): void {
  const target =
    h.id !== undefined && h.kind !== "track"
      ? { kind: h.kind, id: h.id }
      : h.ref
        ? { ref: h.ref }
        : null;
  if (!target) return;
  void s.call("player.play", { target }).then((r) => r && s.setPlayer(r));
  s.toast(`Playing “${h.track?.title ?? h.label}”`);
}

export const searchView: ViewDef = {
  id: "search",
  kind: "list",
  title: () => "Search",
  crumb({ store }) {
    const q = searchState(store).q.trim();
    return q ? ["Search", `“${q}”`] : ["Search"];
  },
  rows({ store }) {
    const st = searchState(store);
    return st.q.trim() ? resultRows(store, st) : recentRows(store);
  },
  foot: ({ store }) =>
    searchState(store).q.trim()
      ? `local results instantly · providers after ${DEBOUNCE_MS} ms`
      : "type to search everything",
  empty({ store }) {
    const st = searchState(store);
    const q = st.q.trim();
    if (!q) return "No recent searches yet";
    if (st.pending || st.local === null) return "searching…";
    return `No results for “${q}” — providers searched: ${ytEnabled(store) ? `${SERVICE_LABEL.ytmusic}, local` : "local"}`;
  },
  enter({ store, ref }) {
    const st = searchState(store);
    // `search:<query>`: a recent search from the palette.
    if (ref.arg && ref.arg !== st.q) setQuery(store, ref.arg);
  },
  head: {
    height: () => 5,
    draw(c, r, { store }) {
      const st = searchState(store);
      const g = store.glyphs;
      const editing = store.ui.insert === "view";
      const box = { x: r.x - 1, y: r.y, w: r.w + 2, h: 3 };
      c.box(box, { heavy: false, color: editing ? "accent" : "border" });
      c.hit({ rect: box, click: () => store.enterInsert("view") });
      const x = r.x + 1;
      const iw = c.text(x, r.y + 1, `${g.search} `, "accent");
      if (st.q || editing) {
        const qw = c.text(x + iw, r.y + 1, st.q, "text", { max: r.w - iw - 3 });
        if (editing) c.text(x + iw + qw, r.y + 1, LITERAL.cursor, "accent");
      } else c.text(x + iw, r.y + 1, "press / to type", "text_dim", { italic: true });

      let y = r.y + 3;
      let tx = r.x;
      const chip = (label: string, on: boolean, fg: "accent" | "accent2", pick: () => void) => {
        const text = on ? `[${label}]` : ` ${label} `;
        const w = c.text(tx, y, text, on ? fg : "text_dim", { bold: on, underline: on });
        c.hit({ rect: { x: tx, y, w, h: 1 }, click: pick });
        tx += w + 1;
      };
      TYPES.forEach((t, i) =>
        chip(t, i === st.type, "accent", () => {
          st.type = i;
          resetCursor(store);
          store.invalidate();
        }),
      );
      if (r.w <= 70) return;
      // `Source:` and its chips follow the tabs, or take the blank row below when they don't fit beside them.
      const chipsW = 8 + SOURCES.reduce((n, x) => n + Bun.stringWidth(x) + 3, 0);
      if (tx + 2 + chipsW > r.x + r.w) {
        y += 1;
        tx = r.x;
      } else tx += 2;
      c.text(tx, y, "Source:", "text_dim");
      tx += 8;
      SOURCES.forEach((t, i) =>
        chip(t, i === st.src, "accent2", () => {
          st.src = i;
          resetCursor(store);
          store.invalidate();
        }),
      );
    },
  },
  insert: {
    onOpen: true,
    hint: "type to search · Tab result type · S-Tab source · ↵ results · Esc done",
    key(k, { store }) {
      const st = searchState(store);
      switch (k) {
        case "Tab":
        case "S-Tab":
          if (k === "Tab") st.type = (st.type + 1) % TYPES.length;
          else st.src = (st.src + 1) % SOURCES.length;
          resetCursor(store);
          store.invalidate();
          return true;
        case "BS":
          setQuery(store, [...st.q].slice(0, -1).join(""));
          return true;
        case "C-u":
          setQuery(store, "");
          return true;
        case "Enter":
          store.addRecentSearch(st.q);
          resetCursor(store);
          return false;
      }
      const ch = printable(k);
      if (!ch) return false;
      setQuery(store, st.q + ch);
      return true;
    },
  },
  open(row, { store }) {
    const d = rowData(row);
    if (!d) return false;
    if ("recent" in d) {
      setQuery(store, d.recent);
      store.addRecentSearch(d.recent);
      return true;
    }
    store.addRecentSearch(searchState(store).q);
    if ("playlist" in d) {
      store.goView(d.playlist);
      return true;
    }
    const h = d.hit;
    if (h.kind === "track" && row.type === "track" && row.track.id > 0) {
      playInContext(store, row);
      return true;
    }
    if (h.kind !== "track" && h.id !== undefined) {
      store.goView({ id: h.kind, arg: String(h.id) });
      return true;
    }
    playTarget(store, h);
    return true;
  },
  context: ({ store }) => ({
    trackIds: store
      .rows()
      .filter((r): r is TrackRow => r.type === "track" && r.track.id > 0)
      .map((r) => r.track.id),
  }),
  onAction(action, count, ctx: ViewCtx) {
    const { store } = ctx;
    switch (action) {
      case "searchNext":
      case "searchPrev":
        if (!searchState(store).q.trim()) return false;
        moveBy(store, action === "searchNext" ? count : -count, false);
        return true;
      case "addEnd":
      case "addNext": {
        const rows = store.selectedRows();
        // Catalog tracks only: the shell queues them (and starts playback when idle).
        if (rows.every((r) => r.type === "track" && r.track.id > 0)) return false;
        queueTargets(store, rows, action === "addNext");
        return true;
      }
      case "like":
      case "download":
      case "yank":
      case "fixMatch": {
        if (store.ui.focus !== "main") return false;
        const provider = store.selectedTracks().find((r) => r.track.id < 0);
        if (!provider) return false;
        store.toast(
          `“${provider.track.title}” is on ${SERVICE_LABEL.ytmusic} only — play or queue it to add it to your library`,
          "warn",
        );
        return true;
      }
      default:
        return false;
    }
  },
};
