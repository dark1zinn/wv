import type { MatchCandidatesView, MatchFeaturesView, TrackInfo } from "../../ipc/protocol.ts";
import { artistsOf, errorText, type Store } from "../store/index.ts";
import { fmtTime, pad, truncEnd } from "../text.ts";
import type { Dialog } from "../views/types.ts";
import type { Color } from "./canvas.ts";

/**
 * Fix match (DemoSpec §4.6, PLAN §17.2): the YouTube Music candidates of a track with their score breakdown. `p`
 * previews 10 s of the selected video, `r` asks the matcher again, Enter pins the choice as a manual link (or, opened
 * from Sync review, resolves the issue with it). Mouse: click selects, double-click pins.
 */

export const LOCAL_ONLY_TOAST = "This track plays from a local file — nothing to match";

/** The track `f` applies to: the cursor/selection's first track with the main pane focused, else the playing one. */
export function openFixMatchForTarget(s: Store): void {
  const t = s.targetTracks()[0];
  if (!t) {
    s.toast("Nothing to match — select a track or play one", "warn");
    return;
  }
  openFixMatch(s, t);
}

export interface FixMatchOptions {
  /** Pin through this instead of `match.pin` (Sync review resolves its issue with the chosen video). */
  pin?(s: Store, videoId: string): void;
}

export function openFixMatch(s: Store, t: TrackInfo, opts: FixMatchOptions = {}): void {
  // A file the user owns with no service link has nothing to match against.
  if (t.local && t.services.length === 0) {
    s.toast(LOCAL_ONLY_TOAST);
    return;
  }
  s.openDialog(fixMatchDialog(s, t, opts));
}

const scoreColor = (n: number): Color => (n >= 0.72 ? "ok" : n >= 0.55 ? "warn" : "err");

const signed = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;

/** `why: title .97 · artist 1.00 · …` (the demo prints every factor with two decimals). */
export function breakdown(f: MatchFeaturesView): string {
  return `why: title ${f.title.toFixed(2)} · artist ${f.artist.toFixed(2)} · duration ${f.duration.toFixed(2)} · type ${signed(f.type)} · penalties ${f.penalty.toFixed(2)}`;
}

function deltaText(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 0 ? `+${s}s` : `−${-s}s`;
}

function fixMatchDialog(s: Store, t: TrackInfo, opts: FixMatchOptions): Dialog {
  const st: {
    view: MatchCandidatesView | null;
    error: string | null;
    sel: number;
    loading: boolean;
    /** The last preview, shown in the dialog (toasts sit under it). */
    status: string;
  } = { view: null, error: null, sel: 0, loading: true, status: "" };
  const load = (refresh: boolean) => {
    st.loading = true;
    s.touch();
    s.request("match.candidates", { trackId: t.id, ...(refresh ? { refresh: true } : {}) }).then(
      (v) => {
        st.view = v;
        st.error = null;
        st.loading = false;
        const cur = v.candidates.findIndex((c) => c.current);
        st.sel = refresh
          ? Math.min(st.sel, Math.max(0, v.candidates.length - 1))
          : Math.max(0, cur);
        s.touch();
      },
      (e) => {
        st.error = errorText(e);
        st.loading = false;
        s.touch();
      },
    );
  };
  const cands = () => st.view?.candidates ?? [];
  const move = (n: number) => {
    st.sel = Math.max(0, Math.min(st.sel + n, cands().length - 1));
  };
  const pin = () => {
    const c = cands()[st.sel];
    if (!c) return;
    s.closeOverlay();
    if (opts.pin) opts.pin(s, c.videoId);
    else
      void s
        .call("match.pin", { trackId: t.id, service: "ytmusic", externalId: c.videoId })
        .then((r) => {
          if (!r) return;
          // The track's confidence (⚠) changed everywhere it is shown.
          s.refresh("library");
          void s.refetchNow("queue");
          void s.refetchNow("player");
          void s.refetchNow("issues");
        });
    s.toast(
      `Pinned match for “${t.title}” → ${c.channel ?? c.title} (manual links are never changed automatically)`,
    );
  };
  load(false);

  return {
    title: `Fix match · ${t.title} — ${artistsOf(t)} (${fmtTime(t.durationMs)})`,
    size: (W, H) => ({
      w: Math.min(96, W - 4),
      h: Math.min(H - 6, Math.max(1, cands().length) + 9),
      y: 3,
    }),
    draw(c, r) {
      const surf = { bg: "surface" as const };
      c.hit({ rect: r, wheel: (dir) => move(dir) });
      const x = r.x + 2;
      const w = r.w;
      c.text(
        x,
        r.y + 1,
        "Candidates on YT Music · ↑/↓ choose · Enter pin · p preview 10 s · r refresh · Esc cancel",
        "text_dim",
        { max: w - 4, ...surf },
      );
      const tw = Math.floor(w * 0.36);
      const cw = Math.floor(w * 0.24);
      c.text(
        x,
        r.y + 3,
        pad("score", 7) + pad("title", tw) + pad("channel", cw) + pad("Δdur", 7) + "type",
        "text_dim",
        {
          bold: true,
          max: w - 4,
          ...surf,
        },
      );
      const list = cands();
      const rows = r.h - 6;
      if (!list.length) {
        const msg = st.loading
          ? "loading candidates…"
          : (st.error ?? "No candidates on YT Music — press r to search again");
        c.text(x, r.y + 4, msg, st.error ? "err" : "text_dim", {
          italic: true,
          max: w - 4,
          ...surf,
        });
        return;
      }
      const top = Math.max(0, st.sel - rows + 1);
      list.slice(top, top + rows).forEach((cand, k) => {
        const i = top + k;
        const y = r.y + 4 + k;
        const on = i === st.sel;
        const bg: Color = on ? "sel_bg" : "surface";
        const fg: Color = on ? "sel_text" : "text";
        if (on) c.fill(r.x + 1, y, w - 2, 1, "sel_bg");
        c.text(x, y, pad(cand.score.toFixed(2), 7), on ? fg : scoreColor(cand.score), {
          bold: true,
          bg,
        });
        c.text(x + 7, y, pad(cand.title, tw), fg, { bg });
        c.text(x + 7 + tw, y, pad(cand.channel ?? "", cw), fg, { bg });
        c.text(x + 7 + tw + cw, y, pad(deltaText(cand.deltaMs), 7), fg, { bg });
        const kind = `${cand.kind ?? ""}${cand.current ? `  ${s.glyphs.check} current` : ""}`;
        c.text(x + 14 + tw + cw, y, truncEnd(kind, Math.max(0, w - tw - cw - 18)), fg, { bg });
        c.hit({
          rect: { x: r.x + 1, y, w: w - 2, h: 1 },
          click: () => {
            st.sel = i;
            s.touch();
          },
          dblclick: () => {
            st.sel = i;
            pin();
          },
        });
      });
      const sel = list[st.sel];
      if (sel)
        c.text(x, r.y + r.h - 2, breakdown(sel.features), "accent2", { max: w - 4, ...surf });
      const status = st.loading ? "refreshing candidates…" : st.status;
      if (status && rows > list.length)
        c.text(x, r.y + r.h - 3, status, st.loading ? "text_dim" : "accent", {
          max: w - 4,
          ...surf,
        });
    },
    key(k) {
      const list = cands();
      switch (k) {
        case "Down":
        case "j":
          move(1);
          return true;
        case "Up":
        case "k":
          move(-1);
          return true;
        case "p": {
          const c = list[st.sel];
          if (!c) return true;
          void s.call("match.preview", { videoId: c.videoId });
          st.status = `Previewing 10 s of “${c.title}”`;
          s.toast(st.status);
          return true;
        }
        case "r":
          if (!st.loading) load(true);
          return true;
        case "Enter":
          pin();
          return true;
        default:
          // Esc and q close the dialog; nothing else leaks to the views underneath.
          return k !== "Esc" && k !== "q";
      }
    },
  };
}
