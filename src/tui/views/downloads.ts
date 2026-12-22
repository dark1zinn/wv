import { renderTemplate } from "../../core/library-path.ts";
import type { DownloadView } from "../../ipc/protocol.ts";
import { endSelection } from "../store/actions.ts";
import { artistsOf, type Store } from "../store/index.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { fmtTime, truncMiddle } from "../text.ts";
import type { Row, Seg, SelectableRow, ViewDef } from "./types.ts";

/**
 * Downloads (DemoSpec §3.6, §7.11, PLAN §17.2): the daemon's jobs with █/░ bars, percent, speed and ETA, kept live by
 * `download.progress` (the store patches the jobs in place). Enter retries a failed job or shows where a finished one
 * was saved; remove cancels queued and running jobs. Retry and cancel show at once through this view's own patches,
 * which drop out when the daemon's list catches up.
 */

/** Optimistic changes by job id: a new status (retry → queued) or `null` (canceled: hidden). */
type Patches = Map<number, DownloadView["status"] | null>;

const patches = (s: Store): Patches => s.viewState<Patches>("downloads:patches", () => new Map());

const ACTIVE: Partial<Record<DownloadView["status"], true>> = { queued: true, running: true };

/** The listed jobs with this view's pending patches applied (canceled jobs leave the list). */
export function jobs(s: Store): DownloadView[] {
  const p = patches(s);
  const out: DownloadView[] = [];
  for (const j of s.d.downloads?.jobs ?? []) {
    if (!p.has(j.id)) {
      if (j.status !== "canceled") out.push(j);
      continue;
    }
    const status = p.get(j.id);
    if (status)
      out.push({ ...j, status, ...(status === "queued" ? { progress: 0, error: null } : {}) });
  }
  return out;
}

const titleOf = (j: DownloadView) => j.track?.title ?? `track ${j.trackId}`;

/** `2.1 MB/s`, `850 kB/s` (decimal units, as download tools print them). */
export function fmtSpeed(bps: number): string {
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} MB/s`;
  if (bps >= 1e3) return `${Math.round(bps / 1e3)} kB/s`;
  return `${Math.round(bps)} B/s`;
}

/** The label after the bar: `42% 2.1 MB/s · 0:13`, `queued · retry in 1:30`, `✗ failed · ↵ retry`, `✓ done · opus`. */
export function statusLabel(s: Store, j: DownloadView): string {
  const g = s.glyphs;
  switch (j.status) {
    case "running": {
      const pct = `${String(Math.round(j.progress * 100)).padStart(3)}%`;
      const speed = j.speedBps ? ` ${fmtSpeed(j.speedBps)}` : "";
      const eta = j.etaS !== null ? ` · ${fmtTime(j.etaS * 1000)}` : "";
      return `${pct}${speed}${eta}`;
    }
    case "queued": {
      const wait = j.nextAt !== null ? j.nextAt - s.now() : 0;
      return wait > 0 ? `queued · retry in ${fmtTime(wait)}` : "queued";
    }
    case "failed":
      return `${g.fail} failed · ↵ retry`;
    case "done":
      return `${g.check} done · ${j.format}`;
    case "canceled":
      return "canceled";
  }
}

function row(s: Store, j: DownloadView, w: number): Row {
  const nw = Math.floor(w * 0.4);
  const t = j.track;
  const name = t ? `${t.title} — ${artistsOf(t)}` : titleOf(j);
  // One blank cell after the name so a cut title (`…`) never runs into the bar.
  const segs: Seg[] = [{ text: name, w: nw - 1 }];
  const label = statusLabel(s, j);
  if (j.status === "done") segs.push({ text: label, at: nw, fg: "ok" });
  else {
    const bw = Math.max(6, Math.min(24, w - nw - 22));
    const fill = Math.round(bw * Math.max(0, Math.min(1, j.progress)));
    const failed = j.status === "failed";
    segs.push(
      { text: LITERAL.blockFull.repeat(fill), at: nw, fg: failed ? "err" : "bar_done" },
      { text: LITERAL.blockEmpty.repeat(bw - fill), fg: failed ? "err" : "bar_todo" },
      { text: label, at: nw + bw + 1, fg: failed ? "err" : "text_dim" },
    );
  }
  return { type: "item", id: `d${j.id}`, segs, match: titleOf(j), data: j.id };
}

const jobOf = (s: Store, r: SelectableRow | undefined): DownloadView | undefined =>
  r?.type === "item" ? jobs(s).find((j) => j.id === r.data) : undefined;

/** Where a job's file is (done) or will be: `library.root` + `library.template` (track numbers aren't known here). */
function destination(s: Store, j: DownloadView): string {
  if (j.path) return j.path;
  const root = s.config.library.root.replace(/\/+$/, "");
  const t = j.track;
  if (!t) return root;
  const artist = artistsOf(t);
  try {
    const rel = renderTemplate(
      s.config.library.template,
      {
        title: t.title,
        artist,
        albumArtist: artist,
        album: t.album ?? "",
        year: t.year,
        track: null,
        disc: null,
      },
      j.format,
    );
    return `${root}/${rel}`;
  } catch {
    return root;
  }
}

/** Rebuild the rows once a second while a queued job counts down to its next attempt (and Downloads is open). */
function tickCountdown(s: Store): void {
  const st = s.viewState("downloads:tick", () => ({ armed: false }));
  if (
    st.armed ||
    !jobs(s).some((j) => j.status === "queued" && j.nextAt !== null && j.nextAt > s.now())
  )
    return;
  st.armed = true;
  s.setTimer(() => {
    st.armed = false;
    if (s.ui.view.id === "downloads") s.invalidate();
  }, 1000);
}

/** Drop the patches of `ids` once the daemon's list reflects them. */
function reconcile(s: Store, ids: number[]): void {
  void s.refetchNow("downloads").then(() => {
    for (const id of ids) patches(s).delete(id);
    s.invalidate();
  });
}

function retry(s: Store, j: DownloadView): void {
  patches(s).set(j.id, "queued");
  s.invalidate();
  void s.call("downloads.retry", { ids: [j.id] }).then(() => reconcile(s, [j.id]));
  s.toast(`Retrying “${titleOf(j)}” with a fresh stream URL`);
}

function cancel(s: Store): void {
  const picked = s.selectedRows().flatMap((r) => {
    const j = jobOf(s, r);
    return j ? [j] : [];
  });
  const active = picked.filter((j) => ACTIVE[j.status]);
  endSelection(s);
  if (!active.length) {
    if (picked.length) s.toast("Only queued and running downloads can be canceled", "warn");
    return;
  }
  const ids = active.map((j) => j.id);
  for (const id of ids) patches(s).set(id, null);
  s.invalidate();
  void s.call("downloads.cancel", { ids }).then(() => reconcile(s, ids));
  s.toast(
    active.length === 1
      ? `Canceled download: ${titleOf(active[0]!)}`
      : `Canceled ${active.length} downloads`,
  );
}

export const downloadsView: ViewDef = {
  id: "downloads",
  kind: "list",
  title: () => "Downloads",
  crumb: () => ["Downloads"],
  follow: true,
  rows({ store }) {
    const w = store.geo().iw;
    tickCountdown(store);
    return jobs(store).map((j) => row(store, j, w));
  },
  foot({ store }) {
    const n = jobs(store).filter((j) => ACTIVE[j.status]).length;
    return `${n} active · ${store.config.library.root}`;
  },
  empty: ({ store }) =>
    store.d.downloads ? "No downloads yet — press D on a track to download it" : "Loading…",
  detail(r, { store }) {
    const j = jobOf(store, r);
    if (!j) return [];
    const t = j.track;
    const head = t ? `${t.title} — ${artistsOf(t)}${t.album ? ` · ${t.album}` : ""}` : titleOf(j);
    const second: Seg =
      j.status === "failed" && j.error
        ? { text: j.error, fg: "warn" }
        : { text: `${LITERAL.arrow} ${destination(store, j)}`, fg: "text_dim" };
    return [[{ text: head, bold: true }], [second]];
  },
  enter({ store }) {
    void store.refetchNow("downloads");
  },
  open(r, { store }) {
    const j = jobOf(store, r);
    if (!j) return false;
    if (j.status === "failed" || j.status === "canceled") retry(store, j);
    else if (j.status === "done") store.toast(`Saved: ${truncMiddle(destination(store, j), 72)}`);
    return true;
  },
  onAction(action, _n, { store }) {
    if (action !== "remove") return false;
    cancel(store);
    return true;
  },
};
