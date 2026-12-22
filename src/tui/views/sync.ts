import type { GroupPlanView, GroupSyncView, IssueView, TrackInfo } from "../../ipc/protocol.ts";
import { confirmDialog } from "../components/confirm.ts";
import { openFixMatch } from "../components/fixmatch.ts";
import { keyFor } from "../store/actions.ts";
import { errorText, SERVICE_LABEL, type Store } from "../store/index.ts";
import type { Color } from "../components/canvas.ts";
import type { Row, Seg, SelectableRow, ViewDef } from "./types.ts";

/**
 * Sync review (DemoSpec §3.7, PLAN §7.3, §17.2): the pending plans of linked groups (a dry run when the view opens)
 * and the open sync issues. Enter takes the row's action: apply a plan (after a confirmation, since it writes to the
 * accounts), pick a YouTube Music match in Fix match, or retry; `s` (or remove) skips.
 */

interface SyncState {
  /** The last dry run's groups; null before the first answer. */
  plans: GroupSyncView[] | null;
  checking: boolean;
  error: string | null;
  /** Issues and plans resolved, skipped or applied here, hidden until the daemon's lists catch up. */
  hidden: Set<string>;
}

const state = (s: Store): SyncState =>
  s.viewState<SyncState>("sync", () => ({
    plans: null,
    checking: false,
    error: null,
    hidden: new Set(),
  }));

/** `+2 → Spotify`, `−1 on YT Music`, `3 unmatched` per side of a plan. */
function planSides(plan: GroupPlanView): string[] {
  return plan.sides.flatMap((side) => {
    const out: string[] = [];
    const label = SERVICE_LABEL[side.service];
    if (side.add.length) out.push(`+${side.add.length} → ${label}`);
    if (side.remove.length) out.push(`−${side.remove.length} on ${label}`);
    if (side.unresolved.length) out.push(`${side.unresolved.length} unmatched`);
    return out;
  });
}

type Item =
  | { kind: "plan"; key: string; group: GroupSyncView; plan: GroupPlanView; confirmed: boolean }
  | { kind: "issue"; key: string; issue: IssueView };

/** What an issue row says and does. */
interface IssueInfo {
  glyph: "fail" | "warn";
  text: string;
  where: string;
  act: string;
  /** Enter opens Fix match (an issue about one track's YouTube Music match). */
  fix: boolean;
}

const quoted = (t: TrackInfo) => `“${t.title}”`;

export function issueInfo(i: IssueView): IssueInfo {
  const svc = i.service ? SERVICE_LABEL[i.service] : "the service";
  const pl = i.playlist ? `“${i.playlist.name}”` : null;
  const place = i.playlist?.name ?? (i.track ? "Liked songs" : "");
  const matchable = i.track !== null && i.service === "ytmusic";
  switch (i.kind) {
    case "unmatched":
      return {
        glyph: "fail",
        text: i.track
          ? `${quoted(i.track)} has no confident match on ${svc}`
          : `No confident match on ${svc}`,
        where: place,
        act: matchable ? "link manually" : "retry matching",
        fix: matchable,
      };
    case "low_confidence": {
      const score = /(\d\.\d+)\s*$/.exec(i.detail ?? "")?.[1];
      const what = i.service === "ytmusic" ? "video" : "track";
      const head = i.track ? quoted(i.track) : "A track";
      return {
        glyph: "warn",
        text: score
          ? `${head} matched a ${svc} ${what} at ${score}`
          : `${head} has only a weak match on ${svc}`,
        where: place,
        act: matchable ? "review match" : "retry matching",
        fix: matchable,
      };
    }
    case "write_failed":
      return {
        glyph: "fail",
        text: i.track
          ? `Couldn’t add ${quoted(i.track)} to ${pl ?? "a playlist"} on ${svc}`
          : `Couldn’t write to ${pl ?? "a playlist"} on ${svc}`,
        where: [place, i.detail].filter(Boolean).join(" · "),
        act: "retry",
        fix: false,
      };
    case "quota":
      return {
        glyph: "warn",
        text: `${svc} quota reached${pl ? ` while writing ${pl}` : ""}`,
        where: [place, i.detail].filter(Boolean).join(" · "),
        act: "retry",
        fix: false,
      };
  }
}

function planText(it: Extract<Item, { kind: "plan" }>): string {
  const sides = planSides(it.plan);
  return `${it.group.name}: ${sides.length ? sides.join(", ") : "nothing to change"}`;
}

function planWhere(s: Store, it: Extract<Item, { kind: "plan" }>): string {
  const lists = it.plan.sides
    .map((x) => `${x.playlistName} (${SERVICE_LABEL[x.service]})`)
    .join(" + ");
  const first = it.confirmed ? "" : " · first run needs your approval";
  const g = s.d.groups.find((x) => x.id === it.group.groupId);
  return `${g?.mode ?? it.plan.mode} · ${lists}${first}`;
}

function items(s: Store): Item[] {
  const st = state(s);
  const out: Item[] = [];
  for (const g of st.plans ?? []) {
    const key = `g${g.groupId}`;
    const confirmed = s.d.groups.find((x) => x.id === g.groupId)?.confirmed ?? true;
    if (!g.plan || (g.plan.empty && confirmed) || st.hidden.has(key)) continue;
    out.push({ kind: "plan", key, group: g, plan: g.plan, confirmed });
  }
  for (const issue of s.d.issues) {
    const key = `i${issue.id}`;
    if (!st.hidden.has(key)) out.push({ kind: "issue", key, issue });
  }
  return out;
}

const itemOf = (s: Store, r: SelectableRow | undefined): Item | undefined =>
  r?.type === "item" ? items(s).find((it) => it.key === r.id) : undefined;

const GLYPH_COLOR: Record<IssueInfo["glyph"] | "sync", Color> = {
  fail: "err",
  warn: "warn",
  sync: "accent2",
};

function row(s: Store, it: Item, w: number): Row {
  const g = s.glyphs;
  let glyph: IssueInfo["glyph"] | "sync" = "sync";
  let text: string;
  if (it.kind === "plan") text = planText(it);
  else ({ glyph, text } = issueInfo(it.issue));
  const icon = glyph === "sync" ? g.repeat : g[glyph];
  return {
    type: "item",
    id: it.key,
    segs: [
      { text: icon, fg: GLYPH_COLOR[glyph] },
      { text, at: 2, w: Math.max(0, w - 2) },
    ],
    match: text,
  };
}

/** Run the dry run (each time the view opens); the plans list fills in when it answers. */
function check(s: Store): void {
  const st = state(s);
  if (st.checking) return;
  st.checking = true;
  st.error = null;
  s.invalidate();
  s.request("playlists.sync", { dryRun: true }).then(
    (r) => {
      st.plans = r.groups;
      st.checking = false;
      // Playlists shows `↻ N changes pending` from the same dry run.
      for (const g of r.groups) {
        if (!g.plan) continue;
        const changes = g.plan.sides.reduce((n, x) => n + x.add.length + x.remove.length, 0);
        const baseAt = s.d.groups.find((x) => x.id === g.groupId)?.baseAt ?? null;
        s.syncPending.set(g.groupId, { changes, baseAt });
      }
      // Plans hidden after apply or skip come back only if the new dry run still has them.
      for (const k of [...st.hidden]) if (k.startsWith("g")) st.hidden.delete(k);
      s.invalidate();
    },
    (e) => {
      st.checking = false;
      st.error = errorText(e);
      s.invalidate();
    },
  );
}

function hide(s: Store, key: string): void {
  state(s).hidden.add(key);
  s.invalidate();
}

function unhide(s: Store, key: string): void {
  state(s).hidden.delete(key);
  s.invalidate();
}

/** `sync.resolve`, hiding the row now; it comes back if the call fails. */
function resolve(
  s: Store,
  it: Extract<Item, { kind: "issue" }>,
  action: "skip" | "retry" | "link",
  externalId?: string,
): void {
  hide(s, it.key);
  void s
    .call("sync.resolve", { issueId: it.issue.id, action, ...(externalId ? { externalId } : {}) })
    .then((r) => {
      if (!r) unhide(s, it.key);
      return s.refetchNow("issues");
    })
    .then(() => {
      state(s).hidden.delete(it.key);
      s.invalidate();
    });
}

function applyPlan(s: Store, it: Extract<Item, { kind: "plan" }>): void {
  const lines: Seg[][] = [[{ text: "This writes to your accounts:", fg: "text_dim" }]];
  for (const side of it.plan.sides) {
    const svc = SERVICE_LABEL[side.service];
    lines.push([
      { text: `${svc} · “${side.playlistName}”`, bold: true },
      { text: `  +${side.add.length} −${side.remove.length}`, fg: "accent2" },
    ]);
    const show = (sign: string, list: TrackInfo[], fg: Color) => {
      for (const t of list.slice(0, 4))
        lines.push([{ text: `  ${sign} ${t.title} — ${t.artists.join(", ")}`, fg }]);
      if (list.length > 4)
        lines.push([{ text: `    … and ${list.length - 4} more`, fg: "text_dim" }]);
    };
    show("+", side.add, "ok");
    show("−", side.remove, "err");
    if (side.unresolved.length)
      lines.push([
        {
          text: `  ${s.glyphs.warn} ${side.unresolved.length} without a confident match (they stay in Sync review)`,
          fg: "warn",
        },
      ]);
  }
  s.openDialog(
    confirmDialog({
      title: `Apply sync plan · ${it.group.name}`,
      lines,
      prompt: "↵ apply · Esc cancel",
      onYes(st) {
        hide(st, it.key);
        st.toast(`Applying ${planText(it)}…`);
        void st.call("playlists.sync", { groupId: it.group.groupId, confirm: true }).then((r) => {
          const g = r?.groups.find((x) => x.groupId === it.group.groupId);
          if (!r || !g) {
            unhide(st, it.key);
            return;
          }
          if (g.error) {
            unhide(st, it.key);
            st.toast(`${g.name}: ${g.error}`, "error");
            return;
          }
          if (g.applied) st.toast(`Synced ${g.name}`);
          else st.toast(`${g.name} wasn’t synced (${g.skipped ?? "nothing to do"})`, "warn");
          void st.refetchNow("playlists");
          void st.refetchNow("issues");
        });
      },
    }),
  );
}

function open(s: Store, it: Item): void {
  if (it.kind === "plan") {
    applyPlan(s, it);
    return;
  }
  const info = issueInfo(it.issue);
  const t = it.issue.track;
  if (info.fix && t) {
    openFixMatch(s, t, {
      pin: (st, videoId) => resolve(st, it, "link", videoId),
    });
    return;
  }
  resolve(s, it, "retry");
  if (
    (it.issue.kind === "unmatched" || it.issue.kind === "low_confidence") &&
    t &&
    it.issue.service
  ) {
    s.toast(
      `Will match ${quoted(t)} on ${SERVICE_LABEL[it.issue.service]} again at the next sync · to pick it yourself: wv link "${t.title}" --service ${it.issue.service} --id <id>`,
    );
  } else s.toast(`Resolved: ${info.act} · the next sync writes it again`);
}

function skip(s: Store): void {
  const it = itemOf(s, s.currentRow());
  if (!it) return;
  if (it.kind === "plan") {
    hide(s, it.key);
    s.toast(`Skipped the ${it.group.name} plan until the next check`);
    return;
  }
  resolve(s, it, "skip");
  s.toast(`Skipped: ${issueInfo(it.issue).text}`);
}

export const syncView: ViewDef = {
  id: "sync",
  kind: "list",
  title: () => "Sync review",
  crumb: () => ["Sync review"],
  follow: true,
  rows({ store }) {
    const st = state(store);
    const w = store.geo().iw;
    const rows: Row[] = items(store).map((it) => row(store, it, w));
    if (st.checking) rows.unshift({ type: "header", text: "checking…", style: "note" });
    else if (st.error)
      rows.unshift({ type: "header", text: `dry run failed: ${st.error}`, style: "note" });
    return rows;
  },
  foot: () => "Enter resolves the selected item",
  empty: ({ store }) =>
    state(store).checking
      ? ""
      : `${store.glyphs.check} Nothing to review — linked playlists are in sync`,
  detail(r, { store }) {
    const it = itemOf(store, r);
    if (!it) return [];
    const skipKey = keyFor(store, "shuffle") ?? "s";
    const { text, where, act } =
      it.kind === "plan"
        ? { text: planText(it), where: planWhere(store, it), act: "apply" }
        : issueInfo(it.issue);
    return [
      [{ text, bold: true }],
      [{ text: where || " ", fg: "text_dim" }],
      [{ text: `Enter: ${act} · ${skipKey}: skip`, fg: "accent" }],
    ];
  },
  enter({ store }) {
    void store.refetchNow("issues");
    check(store);
  },
  open(r, { store }) {
    const it = itemOf(store, r);
    if (!it) return false;
    open(store, it);
    return true;
  },
  onAction(action, _n, { store }) {
    // `s` (shuffle elsewhere) and remove skip the selected item here (PLAN §17.2 *skip*).
    if (action !== "shuffle" && action !== "remove") return false;
    skip(store);
    return true;
  },
};
