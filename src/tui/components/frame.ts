import type { ProviderView } from "../../ipc/protocol.ts";
import type { AccountServiceName } from "../../ipc/schema.ts";
import { displaySeq } from "../keymap/index.ts";
import { fitSidebar } from "../layout.ts";
import {
  like,
  nudgeSeek,
  nudgeVolume,
  runShared,
  seekFraction,
  setVolume,
} from "../store/actions.ts";
import { ENGINE_NAME } from "../../cli/format.ts";
import { artistsOf, SOURCE_LABEL, type Store, sidebarEntries } from "../store/index.ts";
import { LITERAL } from "../theme/glyphs.ts";
import { fmtTime, pad } from "../text.ts";
import { openAccount } from "../views/accounts.ts";
import { viewKey } from "../views/types.ts";
import type { Canvas, Color, Hit, Rect } from "./canvas.ts";

/** Title bar, sidebar, now-playing bar and mode line (DemoSpec §1–§2). */

/** A provider counts as expiring when it says so or its login dies within this long. */
const EXPIRY_WARN_MS = 14 * 86_400_000;
/** Below this width the volume shows as a number only. */
const VOLUME_BARS_COLS = 60;
const VOLUME_LABEL = "vol ";
/** What a wheel notch changes on the volume (like the volume keys) and on the progress bar. */
export const VOLUME_STEP = 5;
const WHEEL_SEEK_MS = 5000;
/** Marquee speed in cells per second (DemoSpec §2.3). */
const MARQUEE_CPS = 3;
const MARQUEE_SEP = "   ·   ";

export function serviceChip(
  s: Store,
  service: AccountServiceName,
  label: string,
  on: Color,
): { text: string; fg: Color } {
  const g = s.glyphs;
  const ps = s.d.providers.filter((p) => p.service === service && p.enabled);
  const expiring = (p: ProviderView) =>
    p.state === "expiring" ||
    (p.loginExpiresAt !== undefined && p.loginExpiresAt - s.now() < EXPIRY_WARN_MS);
  if (ps.some((p) => p.state === "ok" && !expiring(p))) return { text: `${g.on} ${label}`, fg: on };
  if (ps.some((p) => (p.state === "ok" || p.state === "expiring") && expiring(p)))
    return { text: `${g.half} ${label}`, fg: "warn" };
  return { text: `${g.off} ${label}`, fg: "text_dim" };
}

/** `◆ Discord` while presence shows, `◇ Discord: private` in private mode, else a dim `○ Discord` (PLAN §19). */
export function discordChip(s: Store): { text: string; fg: Color } {
  const g = s.glyphs;
  switch (s.d.discord?.state) {
    case "connected":
      return { text: `${g.dia} Discord`, fg: "disc" };
    case "private":
      return { text: `${g.diaOff} Discord: private`, fg: "text_dim" };
    default:
      return { text: `${g.off} Discord`, fg: "text_dim" };
  }
}

/** `⊘ offline` without internet, `⚠ YouTube failing` while its songs don't load (PLAN §23), else null. */
export function networkBadge(s: Store): { text: string; fg: Color } | null {
  const n = s.d.network;
  if (n?.online === false) return { text: `${s.glyphs.offline} offline`, fg: "warn" };
  return n?.youtubeFailing ? { text: `${s.glyphs.warn} YouTube failing`, fg: "warn" } : null;
}

/** Where the title bar's text starts after the ` wv ` label. */
const TITLE_TEXT_X = 6;

export function drawTitleBar(c: Canvas, s: Store): void {
  const g = s.geo();
  if (g.titleY === null) return;
  const y = g.titleY;
  c.fill(0, y, g.W, 1, "surface");
  c.text(1, y, " wv ", "accent_text", { bg: "accent", bold: true });
  const accounts = (service?: AccountServiceName) => () => {
    const p = s.d.providers.find((x) => x.service === service && x.enabled);
    if (p) openAccount(s, p.id);
    else s.goView({ id: "accounts", arg: "" });
  };
  const chips: { text: string; fg: Color; click?: () => void }[] = [
    { ...serviceChip(s, "spotify", "Spotify", "spot"), click: accounts("spotify") },
    { ...serviceChip(s, "ytmusic", "YT Music", "ytm"), click: accounts("ytmusic") },
    { ...discordChip(s), click: accounts() },
  ];
  const shown = g.allChips ? chips : chips.slice(-2);
  const badge = networkBadge(s);
  if (badge) shown.unshift(badge);
  // Chips give way from the left (the badge last) so they never run into the ` wv ` label.
  const width = () => shown.reduce((n, it) => n + Bun.stringWidth(it.text) + 2, -2);
  while (shown.length && width() > g.W - 1 - TITLE_TEXT_X)
    shown.splice(badge && shown.length > 1 ? 1 : 0, 1);
  let right = g.W - 1;
  for (let i = shown.length - 1; i >= 0; i--) {
    const { text, fg, click } = shown[i]!;
    const x = c.textR(right, y, text, fg);
    if (click) c.hit({ rect: { x, y, w: right - x, h: 1 }, click });
    right = x - 2;
  }
  const crumb = s.view().crumb(s.ctx()).filter(Boolean).join(LITERAL.crumbSep);
  c.text(TITLE_TEXT_X, y, crumb, "text_dim", {
    max: Math.max(0, Math.min(g.W - 50, right - TITLE_TEXT_X)),
  });
}

export function drawSidebar(c: Canvas, s: Store): void {
  const g = s.geo();
  if (g.SW === 0) return;
  const focused = s.ui.focus === "side";
  c.box(
    { x: 0, y: g.bodyY, w: g.SW, h: g.bodyH },
    { heavy: focused, color: focused ? "accent" : "border" },
  );
  c.hit({
    rect: { x: 0, y: g.bodyY, w: g.SW, h: g.bodyH },
    click: () => (s.ui.focus = "side"),
    wheel: (dir) => {
      s.ui.focus = "side";
      runShared(s, dir < 0 ? "up" : "down");
    },
  });
  const entries = sidebarEntries(s);
  const shown = fitSidebar(
    entries.map((e) => e.kind),
    g.sideRows,
    { compact: g.compactSidebar, selected: s.ui.sideIdx },
  );
  const current = viewKey(s.ui.view);
  shown.forEach((i, k) => {
    const e = entries[i]!;
    const y = g.bodyY + 1 + k;
    if (e.kind === "sep") {
      c.text(2, y, LITERAL.hline.repeat(Math.max(0, g.SW - 4)), "border");
      return;
    }
    const selected = focused && i === s.ui.sideIdx;
    const isCurrent = e.view !== undefined && viewKey(e.view) === current;
    if (e.view)
      c.hit({
        rect: { x: 1, y, w: g.SW - 2, h: 1 },
        click: () => {
          s.ui.focus = "side";
          s.ui.sideIdx = i;
          s.goView(e.view!, { keepFocus: true });
        },
      });
    if (selected) {
      c.fill(1, y, g.SW - 2, 1, "sel_bg");
      c.text(1, y, s.glyphs.bar, "sel_text", { bg: "sel_bg" });
    } else if (isCurrent) c.text(1, y, s.glyphs.sel, "accent");
    if (e.kind === "header") {
      if (g.compactSidebar) return;
      c.text(
        2,
        y,
        e.label.toUpperCase(),
        selected ? "sel_text" : isCurrent ? "accent" : "text_dim",
        {
          bold: true,
        },
      );
      return;
    }
    const fg: Color = selected ? "sel_text" : isCurrent ? "accent" : "text";
    c.text(2, y, e.icon, fg);
    if (g.compactSidebar) return;
    const right = e.right ?? "";
    const rw = Bun.stringWidth(right);
    c.text(4, y, pad(e.label, Math.max(0, g.SW - 6 - (rw ? rw + 1 : 0))), fg, {
      bold: isCurrent && !selected,
    });
    if (rw)
      c.text(g.SW - 2 - rw, y, right, selected ? "sel_text" : (e.rightColor ?? "text_dim"), {
        bold: e.kind === "playlist",
      });
  });
}

/** `YT Music · opus 160k`, `local · opus 160k`, `Spotify Connect`, `Spotify · librespot` (DemoSpec §2.3). */
export function sourceText(s: Store): string {
  const p = s.d.player;
  if (!p?.track) return "";
  // A Spotify device decodes the audio: wv knows no codec, only which engine plays it.
  if (p.engine === "spotify-connect") return ENGINE_NAME[p.engine];
  const src = SOURCE_LABEL[p.track.source];
  if (p.engine === "librespot") return `${src} · ${ENGINE_NAME[p.engine]}`;
  const st = p.stream;
  const fmt = st
    ? [st.codec, st.bitrateKbps ? `${st.bitrateKbps}k` : null].filter(Boolean).join(" ")
    : "";
  return fmt ? `${src} · ${fmt}` : src;
}

/** A progress bar's mouse: click or drag to seek, the wheel moves by a few seconds. */
export function seekTarget(s: Store, rect: Rect): Hit {
  const at = (px: number) => (rect.w > 1 ? (px - rect.x) / (rect.w - 1) : 0);
  return {
    rect,
    click: (px) => seekFraction(s, at(px)),
    wheel: (dir) => nudgeSeek(s, -dir * WHEEL_SEEK_MS),
    drag: (px, _py, end) => {
      const f = Math.max(0, Math.min(1, at(px)));
      if (end) {
        s.ui.dragSeek = null;
        seekFraction(s, f);
      } else s.ui.dragSeek = f;
      s.touch();
    },
  };
}

export function drawNowPlaying(c: Canvas, s: Store): void {
  const g = s.geo();
  const { W, npY } = g;
  if (npY < 0 || npY + 1 >= g.rows) return;
  c.fill(0, npY, W, 2, "surface");
  const p = s.d.player;
  const t = p?.track;
  const gl = s.glyphs;
  if (!p || !t) {
    c.text(1, npY, `${gl.stop} Nothing playing — choose a track and press Enter`, "text_dim");
    return;
  }
  const playing = p.status === "playing";
  c.text(1, npY, playing ? gl.play : gl.pause, "accent", { bold: true });
  c.hit({ rect: { x: 1, y: npY, w: 2, h: 1 }, click: () => runShared(s, "toggle") });

  // Right cluster, left to right: heart, shuffle, repeat, volume (3-space gaps). Narrow screens drop the bars.
  const on = Math.round((p.volume / 100) * 10);
  const bars = p.muted ? gl.voloff.repeat(10) : gl.vol.repeat(on) + gl.voloff.repeat(10 - on);
  const level = p.muted ? "muted" : `${String(p.volume).padStart(3)}%`;
  const vol = VOLUME_LABEL + (W >= VOLUME_BARS_COLS ? `${bars} ${level}` : level.trim());
  const liked = s.likedOn(t).length > 0;
  const items: { text: string; fg: Color; click(): void; wheel?(dir: -1 | 1): void }[] = [
    {
      text: liked ? gl.heart : gl.noheart,
      fg: liked ? "err" : "text_dim",
      click: () => like(s, [t]),
    },
  ];
  if (g.wideNowPlaying) {
    items.push({
      text: `${gl.shuffle} ${p.shuffle ? "shuffle" : "off"}`,
      fg: p.shuffle ? "accent" : "text_dim",
      click: () => runShared(s, "shuffle"),
    });
    items.push({
      text: `${gl.repeat} ${p.repeat}`,
      fg: p.repeat !== "off" ? "accent" : "text_dim",
      click: () => runShared(s, "repeat"),
    });
  }
  const volumeWheel = (dir: -1 | 1) => nudgeVolume(s, -dir * VOLUME_STEP);
  items.push({ text: vol, fg: "text", click: () => runShared(s, "mute"), wheel: volumeWheel });
  const total = items.reduce((n, it) => n + Bun.stringWidth(it.text), 0) + 3 * (items.length - 1);
  const rx = W - 1 - total;
  let x = rx;
  for (const it of items) {
    const w = c.text(x, npY, it.text, it.fg);
    c.hit({ rect: { x, y: npY, w, h: 1 }, click: it.click, wheel: it.wheel });
    x += Bun.stringWidth(it.text) + 3;
  }
  if (W >= VOLUME_BARS_COLS) {
    // The bars are a slider: each is 10 %, left of the first is 0.
    const x0 = W - 1 - Bun.stringWidth(vol) + VOLUME_LABEL.length;
    const set = (px: number) => setVolume(s, (px - x0 + 1) * 10, true);
    c.hit({ rect: { x: x0, y: npY, w: 10, h: 1 }, click: set, drag: set, wheel: volumeWheel });
  }

  const line = `${t.title} — ${artistsOf(t)}${t.album ? ` · ${t.album}` : ""}`;
  const avail = Math.max(0, rx - 4);
  const lw = Bun.stringWidth(line);
  c.hit({
    rect: { x: 3, y: npY, w: Math.min(lw, avail), h: 1 },
    click: () => runShared(s, "view:queue"),
  });
  if (lw > avail && !s.config.ui.reduce_motion && avail > 0) {
    // Marquee: the line scrolls with a separator, by elapsed time since the track started.
    const loop = line + MARQUEE_SEP;
    const chars = [...loop];
    const off = Math.floor(((s.now() - s.marqueeSince) / 1000) * MARQUEE_CPS) % chars.length;
    const text = chars.slice(off).join("") + loop + loop;
    c.text(3, npY, text, "text", { bold: true, max: avail });
  } else c.text(3, npY, line, "text", { bold: true, max: avail });

  // Row 2: elapsed, the bar, duration, source.
  const y = npY + 1;
  const dur = p.durationMs ?? t.durationMs;
  // Reduced motion: the bar moves in whole seconds whatever repaints it (PLAN §17.5 "1 Hz steps").
  const pos = s.config.ui.reduce_motion ? Math.floor(s.position() / 1000) * 1000 : s.position();
  const left = ` ${fmtTime(pos)} `;
  const right = ` ${fmtTime(dur)} `;
  const src = g.wideNowPlaying ? `  ${sourceText(s)}` : "";
  const bx = 1 + Bun.stringWidth(left);
  const bw = W - 2 - Bun.stringWidth(left) - Bun.stringWidth(right) - Bun.stringWidth(src);
  c.text(1, y, left, "text_dim");
  if (bw > 0) {
    const frac = s.ui.dragSeek ?? (dur > 0 ? pos / dur : 0);
    const k = Math.max(0, Math.min(bw - 1, Math.floor(bw * frac)));
    c.text(bx, y, LITERAL.rule.repeat(k), "bar_done");
    c.text(bx + k, y, LITERAL.knob, "accent");
    c.text(bx + k + 1, y, LITERAL.rule.repeat(bw - k - 1), "bar_todo");
    c.hit(seekTarget(s, { x: bx, y, w: bw, h: 1 }));
  }
  c.text(bx + Math.max(0, bw), y, right, "text_dim");
  if (src) c.text(bx + Math.max(0, bw) + Bun.stringWidth(right), y, src, "text_dim");
}

export const MODE_BG: Record<string, Color> = {
  NORMAL: "accent",
  INSERT: "ok",
  VISUAL: "accent2",
  SELECT: "accent2",
  COMMAND: "warn",
};

/** The mode line's hint (DemoSpec §2.4 `hintText()`). */
export function hintText(s: Store): string {
  const es = s.engineState;
  if (es.hint) return es.hint;
  if (s.ui.hint) return s.ui.hint;
  const def = s.view();
  if (s.mode === "INSERT")
    return s.ui.insert === "drawer"
      ? "type to filter · ↵ open · Esc clear"
      : s.ui.insert === "view" && def.insert
        ? def.insert.hint
        : "type to filter · ↵ keep · Esc clear";
  if (s.mode === "VISUAL" || s.mode === "SELECT")
    return "j/k extend · d remove · y yank · a queue · Esc exit";
  const own = def.hint?.(s.ctx());
  if (own) return own;
  switch (s.engine.keymap) {
    case "vim":
      return `␣ play/pause · ↵ play · / filter · : cmd · g… goto · ${s.engine.leader ?? "\\"} leader · ? help`;
    case "helix":
      return "␣ space menu · ↵ play · x select · g… goto · : cmd · ? help";
    default:
      return "␣ play/pause · ↵ play · / filter · : commands · 1-9 views · ? help";
  }
}

export function drawStatus(c: Canvas, s: Store): void {
  const g = s.geo();
  const y = g.stY;
  c.fill(0, y, g.W, 1, "bg");
  const mode = s.mode;
  let x = c.text(0, y, ` ${mode} `, "accent_text", { bg: MODE_BG[mode] ?? "accent", bold: true });
  const es = s.engineState;
  const pending = es.count + (es.pending.length ? `${displaySeq(es.pending)}…` : "");
  if (pending) x += 1 + c.text(x + 1, y, pending, "accent2", { bold: true });
  const right = `${ENGINE_NAME[s.d.player?.engine ?? "mpv"]} · none`;
  let rx = c.textR(g.W - 1, y, right, "text_dim");
  // Without a title bar the badge moves here.
  const badge = g.titleY === null ? networkBadge(s) : null;
  if (badge) rx = c.textR(rx - 2, y, badge.text, badge.fg);
  c.text(x + 1, y, hintText(s), "text_dim", {
    max: Math.max(0, Math.min(g.W - x - 30, rx - x - 3)),
  });
}
