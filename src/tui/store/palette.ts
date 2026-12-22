import { BUILTIN_THEMES } from "../theme/themes.ts";
import { ACTIONS, type ActionInfo } from "../keymap/actions.ts";
import { type ActionId, displaySeq, KEYMAP_NAMES } from "../keymap/index.ts";
import { COMMANDS } from "../views/registry.ts";
import type { Command, Dialog } from "../views/types.ts";
import { type Store, sidebarPlaylists } from "./index.ts";
import { rank } from "./input.ts";

/**
 * Command palette entries (DemoSpec §4.1 with real data): actions, views, settings shortcuts, messages, then the
 * playlists and groups from the store, recent searches and commands views registered. Ranked by fuzzy label match.
 */

export interface PaletteItem {
  cmd: Command;
  /** Display of the first binding in the active keymap, or "". */
  keys: string;
}

const THEME_LABEL: Record<string, string> = {
  wave: "wave",
  "wave-light": "wave light",
  "gruvbox-dark": "gruvbox dark",
  "gruvbox-light": "gruvbox light",
  "high-contrast": "high contrast",
  mono: "mono",
};

const act = (label: string, action: ActionId): Command => ({ label, action });

function setConfig(s: Store, key: string, value: string, toast: string): void {
  s.toast(toast);
  void s.call("config.set", { key, value });
}

/** Every command, in declared order. */
export function paletteCommands(s: Store): Command[] {
  const cmds: Command[] = [
    act("Play / pause", "toggle"),
    act("Next track", "next"),
    act("Previous track", "prev"),
    act("Toggle shuffle", "shuffle"),
    act("Cycle repeat", "repeat"),
    act("Like / unlike", "like"),
    act("Go to Search", "view:search"),
    act("Go to Liked songs", "view:liked"),
    act("Go to Albums", "view:albums"),
    act("Go to Artists", "view:artists"),
    act("Go to Local files", "view:local"),
    act("Go to Playlists", "view:playlists"),
    act("Go to Queue", "view:queue"),
    act("Go to Downloads", "view:downloads"),
    act("Go to Sync review", "view:sync"),
    act("Go to Accounts", "view:accounts"),
    act("Go to Settings", "view:settings"),
    act("Lyrics", "lyrics"),
    act("Toggle info pane", "toggleInfo"),
    act("Fix match for selection", "fixMatch"),
    act("Download selection", "download"),
    act("Discord: toggle private mode", "discordPrivate"),
    { label: "Sync now (dry run)", run: syncDryRun },
    {
      label: "Lyrics offset +250 ms",
      run: (st) => lyricsOffsetCommand(st, 250),
    },
    {
      label: "Lyrics offset −250 ms",
      run: (st) => lyricsOffsetCommand(st, -250),
    },
    ...KEYMAP_NAMES.map((k): Command => ({
      label: `Keymap: ${k}`,
      run: (st) => setConfig(st, "ui.keymap", k, `Keymap: ${k}`),
    })),
    ...BUILTIN_THEMES.map((t): Command => ({
      label: `Theme: ${THEME_LABEL[t] ?? t}`,
      run: (st) => setConfig(st, "ui.theme", t, `Theme: ${t}`),
    })),
    {
      label: "Messages",
      run: (st) => st.openDialog(messagesDialog()),
    },
    act("Help", "help"),
    act("Quit TUI (daemon keeps playing)", "quit"),
    ...sidebarPlaylists(s).map((p): Command => ({
      label: `Open playlist: ${p.name}  [${p.badge}]`,
      run: (st) => st.goView(p.ref),
    })),
    ...s.ui.recentSearches.map((q): Command => ({
      label: `Search: ${q}`,
      run: (st) => st.goView({ id: "search", arg: q }),
    })),
    ...COMMANDS,
  ];
  // Every other action with a palette label (PLAN §17.5: every action is reachable from the palette).
  const labels = new Set(cmds.map((c) => c.label));
  for (const [id, info] of Object.entries(ACTIONS) as [ActionId, ActionInfo][]) {
    if (!info.palette || labels.has(info.palette)) continue;
    labels.add(info.palette);
    cmds.push(act(info.palette, id));
  }
  return cmds;
}

/** Ranked palette rows for `query`. */
export function paletteItems(s: Store, query: string): PaletteItem[] {
  return rank(paletteCommands(s), query, (c) => c.label).map((cmd) => {
    const b = cmd.action ? s.engine.bindingsFor(cmd.action)[0] : undefined;
    return { cmd, keys: b ? displaySeq(b) : "" };
  });
}

function lyricsOffsetCommand(s: Store, delta: number): void {
  if (!s.d.lyrics) {
    s.toast("Nothing playing — lyrics follow the current track", "warn");
    return;
  }
  s.lyricsOffset(delta);
  const ms = s.d.lyrics.offsetMs;
  s.toast(`Lyrics offset ${ms >= 0 ? "+" : "−"}${Math.abs(ms)} ms`);
}

/** `Sync now (dry run)`: pull and plan without writing; a one-line summary per linked group. */
function syncDryRun(s: Store): void {
  s.toast("Sync dry run started…");
  void s.call("playlists.sync", { dryRun: true }).then((r) => {
    if (!r) return;
    for (const g of r.groups) {
      if (!g.plan) continue;
      const changes = g.plan.sides.reduce((n, x) => n + x.add.length + x.remove.length, 0);
      const baseAt = s.d.groups.find((x) => x.id === g.groupId)?.baseAt ?? null;
      s.syncPending.set(g.groupId, { changes, baseAt });
    }
    s.invalidate();
    const parts = r.groups.map((g) => {
      if (g.error) return `${g.name}: ${g.error}`;
      if (g.skipped && !g.plan) return `${g.name}: skipped (${g.skipped})`;
      if (!g.plan || g.plan.empty) return `${g.name} ✓ in sync`;
      const sides = g.plan.sides.flatMap((side) => {
        const out: string[] = [];
        const label = side.service === "spotify" ? "Spotify" : "YT Music";
        if (side.add.length) out.push(`+${side.add.length} → ${label}`);
        if (side.remove.length) out.push(`−${side.remove.length} on ${label}`);
        if (side.unresolved.length) out.push(`${side.unresolved.length} unmatched`);
        return out;
      });
      return `${g.name} ${sides.join(", ")}`;
    });
    s.toast(`Sync dry run: ${parts.length ? parts.join(" · ") : "no linked playlists"}`);
  });
}

/** `:messages` (DemoSpec §4.5): every toast of the session with its time. */
export function messagesDialog(): Dialog {
  return {
    title: "Messages · Esc close",
    size: (W, H) => ({ w: Math.min(80, W - 4), h: Math.min(H - 4, 20), y: 2 }),
    draw(c, r, s) {
      const inner = r.h - 2;
      if (!s.messages.length) {
        c.text(r.x + 2, r.y + 1, "No messages yet", "text_dim", { italic: true });
        return;
      }
      const shown = s.messages.slice(-inner);
      shown.forEach((m, i) => {
        const d = new Date(m.at);
        const hh = [d.getHours(), d.getMinutes(), d.getSeconds()]
          .map((n) => String(n).padStart(2, "0"))
          .join(":");
        const fg = m.level === "error" ? "err" : m.level === "warn" ? "warn" : "text";
        // The glyph carries the level too: colour alone isn't enough (PLAN §17.5).
        const mark = m.level === "error" ? s.glyphs.fail : m.level === "warn" ? s.glyphs.warn : " ";
        c.text(r.x + 2, r.y + 1 + i, `${hh} ${mark} ${m.text}`, fg, { max: r.w - 4 });
      });
    },
    key(k, s) {
      if (k === "Enter" || k === "q" || k === "Esc") {
        s.closeOverlay();
        return true;
      }
      return true;
    },
  };
}
