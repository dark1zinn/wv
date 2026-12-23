import { Exit } from "../../cli/exit.ts";
import type { RepeatMode, TrackInfo } from "../../ipc/protocol.ts";
import { type ActionId, displaySeq } from "../keymap/index.ts";
import { infoMinCols } from "../layout.ts";
import { fmtTime } from "../text.ts";
import { ACTION_HOOKS } from "../views/registry.ts";
import type { TrackRow, ViewId } from "../views/types.ts";
import { firstSelectable, lastSelectable, snap, step } from "./cursor.ts";
import { SERVICE_LABEL, type Store, sideSelectable, sidebarEntries } from "./index.ts";
import { toggleZen, zenAction } from "./zen.ts";

/**
 * Shell actions (DemoSpec §6–§7) that don't belong to one view. Order: the current view's `onAction` (main pane
 * focused, or always for view-specific actions), then `ACTION_HOOKS` from views/registry.ts, then the defaults
 * here. Every daemon call is fire-and-forget with an optimistic update; replies reconcile.
 */

export const QUIT_MESSAGE = "wv: TUI closed — wvd keeps playing in the background";
export const QUIT_ALL_MESSAGE = "wv: TUI closed — daemon stopped";

/** Actions a view may claim from any pane (they act on its selection or the playing track). */
const VIEW_ANYWHERE: ReadonlySet<ActionId> = new Set<ActionId>([
  "lyrics",
  "fixMatch",
  "discordPrivate",
]);

const REPEAT_NEXT: Record<RepeatMode, RepeatMode> = { all: "one", one: "off", off: "all" };

/** The first key bound to `action` in the active keymap, for messages (`Ctrl-Z to undo`). */
export function keyFor(s: Store, action: ActionId): string | null {
  const b = s.engine.bindingsFor(action)[0];
  return b ? displaySeq(b) : null;
}

export function runAction(s: Store, requested: ActionId, count: number): void {
  // The Lyrics view only makes sense for a playing track: `view:lyrics` is `lyrics` under its view name.
  const action = requested === "view:lyrics" ? "lyrics" : requested;
  const def = s.view();
  // In Zen the view is only there while it is open: elsewhere its keys mean the player.
  const reaches = s.ui.focus === "main" || (!s.zen.on && VIEW_ANYWHERE.has(action));
  if (reaches && def.onAction?.(action, count, s.ctx())) return;
  if (s.zen.on && zenAction(s, action, count)) return;
  if (ACTION_HOOKS[action]?.(count, s)) return;
  runShared(s, action, count);
}

/**
 * Run an action without asking the view first: a click on the now-playing bar means the player, also where a view uses
 * the same key for something else (`s` skips an issue in Sync review).
 */
export function runShared(s: Store, action: ActionId, count = 1): void {
  const def = s.view();
  if (action.startsWith("view:")) {
    s.goView({ id: action.slice(5) as ViewId, arg: "" });
    return;
  }
  switch (action) {
    // ── overlays and modes ──
    case "help":
      s.ui.overlay = { kind: "help", query: "", scroll: 0, typing: false };
      return;
    case "palette":
      s.ui.overlay = { kind: "palette", query: "", sel: 0 };
      s.engine.setMode("COMMAND");
      return;
    case "filter":
      if (def.filterable === false) return;
      if (def.insert) s.enterInsert("view");
      else s.enterInsert("filter");
      return;
    case "cancel":
      cancel(s);
      return;
    case "ui.zen":
      toggleZen(s);
      return;
    case "redraw":
      s.deps.redraw?.();
      s.toast("Redrew screen");
      return;
    case "quit":
      s.exit(Exit.ok, QUIT_MESSAGE);
      return;
    case "quitAll":
      void s.call("system.shutdown", {}).then((r) => {
        if (r) s.exit(Exit.ok, QUIT_ALL_MESSAGE);
      });
      return;
    case "toggleInfo": {
      s.ui.showInfo = !s.ui.showInfo;
      const layout = s.config.ui.layout;
      if (s.ui.showInfo && s.geo().RW === 0)
        s.toast(
          layout === "compact"
            ? "The compact layout has no info pane — use the Lyrics view, or set Layout to auto in Settings"
            : `Info pane needs at least ${infoMinCols(layout)} columns — use the Lyrics view instead`,
          "warn",
        );
      if (s.ui.focus === "right" && s.geo().RW === 0) s.ui.focus = "main";
      return;
    }
    case "lyrics":
      if (!s.d.player?.track) {
        s.toast("Nothing playing — lyrics follow the current track", "warn");
        return;
      }
      s.goView({ id: "lyrics", arg: "" });
      return;
    case "discordPrivate": {
      const d = s.d.discord;
      if (d && !d.enabled) {
        s.toast("Discord presence is off — turn it on in Accounts or Settings", "warn");
        return;
      }
      // Unknown state (status didn't answer): ask for private mode, the reply says what the daemon has.
      s.setDiscord({ private: !(d?.private ?? false) });
      return;
    }

    // ── panes ──
    case "focusNext":
    case "focusPrev": {
      const panes = visiblePanes(s);
      const i = panes.indexOf(s.ui.focus);
      const d = action === "focusNext" ? 1 : -1;
      s.ui.focus = panes[(i + d + panes.length) % panes.length]!;
      return;
    }
    case "focusLeft":
    case "focusRight": {
      const panes = visiblePanes(s);
      const i = panes.indexOf(s.ui.focus);
      const j = Math.max(0, Math.min(panes.length - 1, i + (action === "focusRight" ? 1 : -1)));
      s.ui.focus = panes[j]!;
      return;
    }

    // ── motion ──
    case "up":
    case "down":
    case "pageUp":
    case "pageDown":
    case "halfUp":
    case "halfDown":
    case "top":
    case "bottom":
      motion(s, action, count);
      return;
    case "extendUp":
    case "extendDown":
      if (s.ui.focus !== "main") return;
      if (s.cursor().anchor === null) s.cursor().anchor = s.cursor().cur;
      moveBy(s, action === "extendUp" ? -count : count, true);
      return;
    case "visual":
    case "selectMode":
      if (s.mode === "VISUAL" || s.mode === "SELECT") {
        s.engine.setMode("NORMAL");
        s.cursor().anchor = null;
        return;
      }
      s.ui.focus = "main";
      s.engine.setMode(action === "visual" ? "VISUAL" : "SELECT");
      s.cursor().anchor = s.cursor().cur;
      return;
    case "extendLine":
      s.ui.focus = "main";
      if (s.cursor().anchor === null) s.cursor().anchor = s.cursor().cur;
      else moveBy(s, count, true);
      return;
    case "selectAll": {
      const rows = s.rows();
      s.ui.focus = "main";
      s.cursor().anchor = firstSelectable(rows);
      s.cursor().cur = lastSelectable(rows);
      return;
    }
    case "collapse":
      s.cursor().anchor = null;
      return;
    case "searchNext":
    case "searchPrev":
      if (!s.ui.filter) {
        s.toast("No active filter — press / first", "warn");
        return;
      }
      moveBy(s, action === "searchNext" ? count : -count, false);
      return;

    // ── playback ──
    case "toggle":
      toggle(s);
      return;
    case "next":
    case "prev":
      skip(s, action, count);
      return;
    case "seekFwd":
    case "seekBack": {
      const delta = (action === "seekFwd" ? 10_000 : -10_000) * count;
      const p = s.d.player;
      if (p?.track) {
        const pos = Math.max(
          0,
          Math.min(p.durationMs ?? Number.MAX_SAFE_INTEGER, s.position() + delta),
        );
        s.d.player = { ...p, positionMs: pos, sampledAt: s.now() };
      }
      void s.call("player.seek", { deltaMs: delta }).then((r) => r && s.setPlayer(r));
      return;
    }
    case "volUp":
    case "volDown": {
      const delta = (action === "volUp" ? 5 : -5) * count;
      const p = s.d.player;
      if (p)
        s.d.player = {
          ...p,
          volume: Math.max(0, Math.min(100, p.volume + delta)),
          muted: delta > 0 ? false : p.muted,
        };
      void s.call("player.volume", { delta }).then((r) => r && s.setPlayer(r));
      return;
    }
    case "mute": {
      const p = s.d.player;
      const on = !p?.muted;
      if (p) s.d.player = { ...p, muted: on };
      s.toast(on ? "Muted" : "Unmuted");
      void s.call("player.mute", { on }).then((r) => r && s.setPlayer(r));
      return;
    }
    case "shuffle": {
      const p = s.d.player;
      const on = !p?.shuffle;
      if (p) s.d.player = { ...p, shuffle: on };
      s.toast(on ? "Shuffle on" : "Shuffle off");
      void s.call("player.shuffle", { on }).then((r) => r && s.setPlayer(r));
      return;
    }
    case "repeat": {
      const p = s.d.player;
      const mode = REPEAT_NEXT[p?.repeat ?? "off"];
      if (p) s.d.player = { ...p, repeat: mode };
      s.toast(`Repeat: ${mode}`);
      void s.call("player.repeat", { mode }).then((r) => r && s.setPlayer(r));
      return;
    }

    // ── library and queue ──
    case "like": {
      const tracks = s.targetTracks();
      if (tracks.length) endSelection(s);
      like(s, tracks);
      return;
    }
    case "open":
      open(s);
      return;
    case "addEnd":
    case "addNext":
      addToQueue(s, action === "addNext");
      endSelection(s);
      return;
    case "download":
      download(s);
      endSelection(s);
      return;
    case "yank":
      yank(s);
      endSelection(s);
      return;
    case "pasteAfter":
    case "pasteBefore":
      paste(s);
      return;
    case "undo":
    case "redo":
      void s.call(action === "undo" ? "queue.undo" : "queue.redo", {}).then((q) => {
        if (!q) return;
        s.setQueue(q);
      });
      // The reply can't say whether anything changed; the mirror's flags can.
      if (action === "undo" && s.d.queue && !s.d.queue.canUndo)
        s.toast("Already at oldest change", "warn");
      else if (action === "redo" && s.d.queue && !s.d.queue.canRedo)
        s.toast("Already at newest change", "warn");
      else s.toast(action === "undo" ? "Undo" : "Redo");
      return;
    case "remove":
      s.toast(`Remove works in the Queue view (${keyFor(s, "view:queue") ?? "Queue"})`, "warn");
      endSelection(s);
      return;
    case "moveUp":
    case "moveDown":
      s.toast("Move works in the Queue view", "warn");
      return;
  }
}

/** Panes on screen, left to right (DemoSpec §7.4). */
export function visiblePanes(s: Store): ("side" | "main" | "right")[] {
  const g = s.geo();
  return [
    ...(g.SW > 0 ? (["side"] as const) : []),
    "main",
    ...(g.RW > 0 ? (["right"] as const) : []),
  ];
}

/** Esc in NORMAL (DemoSpec §7.3): mode, then anchor, then filter, then error toasts. */
export function cancel(s: Store): void {
  const c = s.cursor();
  if (s.mode !== "NORMAL") {
    s.normal();
    c.anchor = null;
  } else if (c.anchor !== null) c.anchor = null;
  else if (s.ui.filter) s.ui.filter = "";
  else s.dismissErrors();
}

/** Selection actions end VISUAL/SELECT and drop the anchor (the engine already left the mode for its own keys). */
export function endSelection(s: Store): void {
  if (s.mode === "VISUAL" || s.mode === "SELECT") s.engine.setMode("NORMAL");
  s.cursor().anchor = null;
}

/** pageSize = max(3, bodyH − 4) (DemoSpec §7.5). */
export const pageSize = (s: Store): number => Math.max(3, s.geo().bodyH - 4);

/** Move the main cursor `n` rows; NORMAL drops the anchor unless `keep` (Shift-arrows). */
export function moveBy(s: Store, n: number, keep: boolean): void {
  const rows = s.rows();
  const c = s.cursor();
  c.cur = step(rows, c.cur, n);
  if (!keep && s.mode === "NORMAL") c.anchor = null;
  s.touch();
}

function motion(s: Store, action: ActionId, count: number): void {
  if (s.ui.focus === "side") {
    sideMotion(s, action, count);
    return;
  }
  if (s.ui.focus === "right") {
    if (action === "up" || action === "down") {
      const delta = (action === "up" ? 250 : -250) * count;
      s.lyricsOffset(delta);
      if (!s.d.lyrics) return;
      const keys = [keyFor(s, "up"), keyFor(s, "down")].filter(Boolean).join("/");
      const ms = s.d.lyrics.offsetMs;
      s.ui.hint = `lyrics offset ${ms >= 0 ? "+" : "−"}${Math.abs(ms)} ms (${keys} in this pane)`;
    }
    return;
  }
  const rows = s.rows();
  const c = s.cursor();
  const page = pageSize(s);
  switch (action) {
    case "up":
      moveBy(s, -count, false);
      return;
    case "down":
      moveBy(s, count, false);
      return;
    case "pageUp":
      moveBy(s, -page, false);
      return;
    case "pageDown":
      moveBy(s, page, false);
      return;
    case "halfUp":
      moveBy(s, -Math.floor(page / 2), false);
      return;
    case "halfDown":
      moveBy(s, Math.floor(page / 2), false);
      return;
    case "top":
      c.cur = firstSelectable(rows);
      if (s.mode === "NORMAL") c.anchor = null;
      return;
    case "bottom":
      c.cur = lastSelectable(rows);
      if (s.mode === "NORMAL") c.anchor = null;
      return;
  }
}

function sideMotion(s: Store, action: ActionId, count: number): void {
  const entries = sidebarEntries(s);
  const sel = entries.map((e, i) => (sideSelectable(e) ? i : -1)).filter((i) => i >= 0);
  let at = Math.max(0, sel.indexOf(s.ui.sideIdx));
  const page = pageSize(s);
  const n =
    action === "up"
      ? -count
      : action === "down"
        ? count
        : action === "pageUp"
          ? -page
          : action === "pageDown"
            ? page
            : action === "halfUp"
              ? -Math.floor(page / 2)
              : action === "halfDown"
                ? Math.floor(page / 2)
                : 0;
  if (action === "top") at = 0;
  else if (action === "bottom") at = sel.length - 1;
  else at = Math.max(0, Math.min(sel.length - 1, at + n));
  s.ui.sideIdx = sel[at] ?? 0;
}

/** Enter: sidebar opens its entry, right pane opens Lyrics, main plays/opens the row (DemoSpec §7.4, §7.9). */
function open(s: Store): void {
  if (s.ui.focus === "side") {
    const e = sidebarEntries(s)[s.ui.sideIdx];
    if (e?.view) s.goView(e.view);
    return;
  }
  if (s.ui.focus === "right") {
    runAction(s, "lyrics", 1);
    return;
  }
  const row = s.currentRow();
  if (!row) return;
  const ctx = s.ctx();
  if (s.view().open?.(row, ctx)) return;
  if (row.type === "track") playInContext(s, row);
}

/** Play a track row in the view's context (`player.play`), toasting `Playing from {crumb}`. */
export function playInContext(s: Store, row: TrackRow): void {
  const def = s.view();
  const ctx = s.ctx();
  const rows = s.rows();
  const tracks = rows.filter((r): r is TrackRow => r.type === "track");
  const at = tracks.indexOf(row);
  // A filter narrows what plays to the matches; otherwise the view's own context (it may be paged).
  const context = s.ui.filter ? null : (def.context?.(ctx) ?? null);
  const params =
    context && "target" in context
      ? { target: context.target, startIndex: rowIndexInAll(s, row) }
      : {
          trackIds:
            context && "trackIds" in context ? context.trackIds : tracks.map((r) => r.track.id),
          startIndex:
            context && "trackIds" in context ? context.trackIds.indexOf(row.track.id) : at,
        };
  if (params.startIndex < 0) params.startIndex = 0;
  optimisticPlay(s, row.track);
  void s.call("player.play", params).then((r) => r && s.setPlayer(r));
  const crumb = def.crumb(ctx).join(" › ");
  if (crumb) s.toast(`Playing from ${crumb}`);
}

/** Index of `row` among all of the view's track and loading rows (a paged context's start index). */
function rowIndexInAll(s: Store, row: TrackRow): number {
  let n = 0;
  for (const r of s.allRows()) {
    if (r === row) return n;
    if (r.type === "track" || r.type === "loading") n++;
  }
  return 0;
}

function optimisticPlay(s: Store, t: TrackInfo): void {
  const p = s.d.player;
  if (!p) return;
  s.d.player = {
    ...p,
    track: t,
    status: "playing",
    positionMs: 0,
    durationMs: t.durationMs,
    sampledAt: s.now(),
  };
}

function toggle(s: Store): void {
  const p = s.d.player;
  if (!p?.track) {
    const row = s.ui.focus === "main" ? s.currentRow() : undefined;
    if (row?.type === "track") open(s);
    else s.toast("Nothing playing — choose a track and press Enter", "warn");
    return;
  }
  const pos = s.position();
  s.d.player = {
    ...p,
    status: p.status === "playing" ? "paused" : "playing",
    positionMs: pos,
    sampledAt: s.now(),
  };
  void s.call("player.toggle", {}).then((r) => {
    if (r) s.setPlayer(r);
    else void s.refetchNow("player");
  });
}

/** `3>` skips three tracks: the calls go out one after another so each starts from the previous result. */
function skip(s: Store, action: "next" | "prev", count: number): void {
  const method = action === "next" ? "player.next" : "player.prev";
  void (async () => {
    for (let i = 0; i < count; i++) {
      const r = await s.call(method, {});
      if (!r) return;
      s.setPlayer(r);
    }
  })();
}

const quote = (t: TrackInfo) => `“${t.title}”`;

/** Like `tracks`, or unlike them when the first one is liked. */
export function like(s: Store, tracks: TrackInfo[]): void {
  if (!tracks.length) {
    s.toast("Nothing playing — choose a track and press Enter", "warn");
    return;
  }
  const on = s.likedOn(tracks[0]!).length === 0;
  const ids = tracks.map((t) => t.id);
  const byId = new Map(tracks.map((t) => [t.id, t]));
  const before = new Map(tracks.map((t) => [t.id, s.likedOn(t)]));
  s.patchLiked(ids, (id) => (on ? [...(byId.get(id)?.services ?? [])] : []));
  void s.call("library.like", { trackIds: ids, on }).then((r) => {
    if (!r) {
      // Back to what was shown before.
      s.patchLiked(ids, (id) => before.get(id) ?? []);
      return;
    }
    const done = r.services
      .filter((x) => x.ok && x.applied > 0)
      .map((x) => SERVICE_LABEL[x.service]);
    const what = tracks.length === 1 ? quote(tracks[0]!) : `${tracks.length} tracks`;
    let text = on ? `♥ Liked ${what}` : `Removed like for ${what}`;
    if (done.length) text += ` on ${done.join(" + ")}`;
    for (const x of r.services)
      if (x.unresolved > 0)
        text += ` · ${x.unresolved} not on ${SERVICE_LABEL[x.service]} → added to Sync review`;
    s.toast(text);
    for (const x of r.services) if (!x.ok && x.error) s.toast(x.error, "error");
    // Liked songs gains or loses the rows; the sidebar count follows.
    s.refresh("library");
    void s.refetchNow("liked");
  });
}

/** `a` / `A` (DemoSpec §7.9): append (or insert after the current track); start playing when nothing is loaded. */
function addToQueue(s: Store, next: boolean): void {
  const tracks = s.ui.focus === "main" ? s.selectedTracks().map((r) => r.track) : [];
  if (!tracks.length) return;
  const ids = tracks.map((t) => t.id);
  const what = tracks.length === 1 ? tracks[0]!.title : `${tracks.length} tracks`;
  const idle = !s.d.player?.track && (s.d.queue?.items.length ?? 0) === 0;
  if (idle) {
    optimisticPlay(s, tracks[0]!);
    void s.call("player.play", { trackIds: ids }).then((r) => r && s.setPlayer(r));
  } else
    void s
      .call("queue.add", { trackIds: ids, position: next ? "next" : "end" })
      .then((q) => q && s.setQueue(q));
  s.toast(next ? `Playing next: ${what}` : `Added to queue: ${what}`);
}

function download(s: Store): void {
  const tracks = s.targetTracks();
  if (!tracks.length) return;
  const cfg = s.config.library;
  void s.call("downloads.enqueue", { trackIds: tracks.map((t) => t.id) }).then((r) => {
    if (!r) return;
    if (r.ids.length === 0) s.toast("Already downloaded or queued");
    else
      s.toast(
        `Queued ${r.ids.length} download${r.ids.length === 1 ? "" : "s"} → ${cfg.root} (${cfg.format})`,
      );
    void s.refetchNow("downloads");
  });
}

function yank(s: Store): void {
  const rows = s.ui.focus === "main" ? s.selectedTracks() : [];
  const tracks = rows.length ? rows.map((r) => r.track) : s.targetTracks();
  if (!tracks.length) return;
  s.ui.yank = tracks.map((t) => t.id);
  s.toast(tracks.length === 1 ? `Yanked ${quote(tracks[0]!)}` : `Yanked ${tracks.length} tracks`);
}

/**
 * Paste the yank into the queue at `position` (outside the Queue view: after the current track; the Queue view
 * passes the cursor's position).
 */
export function paste(s: Store, position: number | "next" = "next"): void {
  const ids = s.ui.yank;
  if (!ids.length) {
    s.toast("Nothing yanked yet", "warn");
    return;
  }
  void s.call("queue.add", { trackIds: ids, position }).then((q) => q && s.setQueue(q));
  s.toast(
    position === "next"
      ? `Put ${ids.length} after the current track`
      : `Put ${ids.length} into queue`,
  );
}

/** The mouse sends bursts (a wheel turn, a drag): each step shows at once, the last value goes out this much later. */
const BURST_MS = 80;

/** Values shown but not sent yet, by what they set. */
const unsent = (s: Store) => s.viewState("unsent", () => new Map<"volume" | "seek", number>());

function sendLater(s: Store, what: "volume" | "seek", value: number, send: (v: number) => void) {
  const values = unsent(s);
  const waiting = values.has(what);
  values.set(what, value);
  if (waiting) return;
  s.setTimer(() => {
    const v = values.get(what)!;
    values.delete(what);
    send(v);
  }, BURST_MS);
}

/** Set the volume (0–100) from the mouse; `unmute` when that asks for sound. */
export function setVolume(s: Store, value: number, unmute: boolean): void {
  const p = s.d.player;
  if (!p) return;
  const volume = Math.max(0, Math.min(100, value));
  if (p.muted && unmute) void s.call("player.mute", { on: false });
  else if (p.volume === volume) return;
  s.d.player = { ...p, volume, muted: p.muted && !unmute };
  s.touch();
  sendLater(s, "volume", volume, (v) => {
    void s.call("player.volume", { value: v }).then((r) => {
      if (r && !unsent(s).has("volume")) s.setPlayer(r);
    });
  });
}

/** Volume by `delta` for wheel notches. */
export function nudgeVolume(s: Store, delta: number): void {
  const now = unsent(s).get("volume") ?? s.d.player?.volume;
  if (now !== undefined) setVolume(s, now + delta, delta > 0);
}

/** Seek by `delta` ms for wheel notches. */
export function nudgeSeek(s: Store, delta: number): void {
  const p = s.d.player;
  if (!p?.track || !p.durationMs) return;
  const from = unsent(s).get("seek") ?? s.position();
  const ms = Math.round(Math.max(0, Math.min(p.durationMs, from + delta)));
  s.d.player = { ...p, positionMs: ms, sampledAt: s.now() };
  s.touch();
  sendLater(s, "seek", ms, (v) => {
    void s.call("player.seek", { ms: v }).then((r) => {
      if (r && !unsent(s).has("seek")) s.setPlayer(r);
    });
  });
}

/** Seek to where synced lyrics line `i` starts (a click on it). */
export function seekToLine(s: Store, i: number): void {
  const p = s.d.player;
  const l = s.d.lyrics;
  const line = l?.lines?.[i];
  if (!p?.track || !l || !line || l.trackId !== p.track.id) return;
  const ms = Math.max(0, line.atMs - l.offsetMs);
  s.d.player = { ...p, positionMs: ms, sampledAt: s.now() };
  s.toast(`Seek ${fmtTime(ms)}`);
  void s.call("player.seek", { ms }).then((r) => r && s.setPlayer(r));
}

/** Scroll the list to `f` (0 top, 1 bottom) of its rows, the cursor with it (the scrollbar). `h`: rows on screen. */
export function scrollToFraction(s: Store, f: number, h: number): void {
  const rows = s.rows();
  const c = s.cursor();
  const at = Math.max(0, Math.min(1, f));
  s.ui.focus = "main";
  c.top = Math.round(at * Math.max(0, rows.length - h));
  c.cur = snap(rows, c.top + Math.round(at * Math.max(0, h - 1)));
  if (s.mode === "NORMAL") c.anchor = null;
}

/** Seek to a fraction of the track (progress bar click/drag), toasting `Seek m:ss`. */
export function seekFraction(s: Store, f: number): void {
  const p = s.d.player;
  if (!p?.track || !p.durationMs) return;
  const fraction = Math.max(0, Math.min(1, f));
  const ms = Math.round(fraction * p.durationMs);
  s.d.player = { ...p, positionMs: ms, sampledAt: s.now() };
  s.toast(`Seek ${fmtTime(ms)}`);
  void s.call("player.seek", { fraction }).then((r) => r && s.setPlayer(r));
}
