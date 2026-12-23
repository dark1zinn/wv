import type { LibraryStatsView, LoginView, ProviderView } from "../../ipc/protocol.ts";
import type { AccountProviderName, BrowserName, Params } from "../../ipc/schema.ts";
import type { Color } from "../components/canvas.ts";
import { chooseDialog } from "../components/choose.ts";
import { confirmDialog } from "../components/confirm.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import { browserLabel } from "../../tools/browsers.ts";
import { ENGINE_NAME } from "../../cli/format.ts";
import { errorText, type Store } from "../store/index.ts";
import type { Row, Seg, SelectableRow, ViewDef } from "./types.ts";

/**
 * Accounts (DemoSpec §3.8, PLAN §6.6, §17.2, §19): the three providers from `providers.list`, the local library and
 * Discord presence. Enter logs out of a connected provider (after a confirmation) or starts its login with the default
 * method and follows it in the background (`providers.login.poll`); `auth.changed` updates the row. Enter on the
 * local library rescans it; on Discord it turns presence on or off (`discord.set`).
 */

const DAY = 86_400_000;
/** How long one `providers.login.poll` waits for the login to leave `pending`. */
const POLL_MS = 2000;

const PROVIDERS: { id: AccountProviderName; name: string; method: string }[] = [
  {
    id: "spotify-web",
    name: "Spotify · web (unofficial)",
    method: "sp_dc cookie → web-player token",
  },
  { id: "spotify-api", name: "Spotify · official API", method: "PKCE · own client ID" },
  { id: "ytmusic", name: "YouTube Music", method: "browser cookies" },
];

const LOGOUT_TOAST: Record<AccountProviderName, string> = {
  "spotify-web": "Logged out of Spotify web · cookie removed from keyring",
  "spotify-api": "Logged out of Spotify API",
  ytmusic: "Logged out of YouTube Music · anonymous search + streaming still work",
};

const ROLE_LABEL: Record<ProviderView["roles"][number], string> = {
  metadata: "metadata",
  library: "library",
  source: "audio source",
};

/** Environment keys the daemon needs to open a login browser on this display and reach this session's keyring. */
const ENV_KEYS = [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE",
  "DBUS_SESSION_BUS_ADDRESS",
] as const;

/** Logins in flight by provider (Enter again doesn't start a second one; remove cancels). */
const logins = (s: Store) =>
  s.viewState("accounts:logins", () => new Map<AccountProviderName, string>());

const stats = (s: Store) =>
  s.resource<LibraryStatsView>("accounts:stats", () => s.request("library.stats", {}), ["library"]);

type Status = { glyph: string; word: string; fg: Color };

/** A provider's glyph and words: `● connected`, `◐ expires in 12 days`, `○ not connected`, `⚠ needs login`. */
export function providerStatus(s: Store, p: ProviderView | undefined): Status {
  const g = s.glyphs;
  if (!p) return { glyph: g.off, word: "not connected", fg: "text_dim" };
  switch (p.state) {
    case "ok":
      return { glyph: g.on, word: "connected", fg: "ok" };
    case "expiring": {
      const days = p.loginExpiresAt ? Math.ceil((p.loginExpiresAt - s.now()) / DAY) : null;
      // The daemon flips the state on its next check; until then a past date reads as expired.
      if (days !== null && days <= 0) return { glyph: g.warn, word: "login expired", fg: "warn" };
      const word =
        days === null ? "expires soon" : `expires in ${days} ${days === 1 ? "day" : "days"}`;
      return { glyph: g.half, word, fg: "warn" };
    }
    case "anonymous":
      return { glyph: g.off, word: "not connected", fg: "text_dim" };
    case "needs-login":
      // Never logged in is "not connected"; a login that died needs the user.
      return p.account || p.message
        ? { glyph: g.warn, word: "needs login", fg: "warn" }
        : { glyph: g.off, word: "not connected", fg: "text_dim" };
    case "error":
      return { glyph: g.warn, word: "error", fg: "err" };
    case "disabled":
      return { glyph: g.off, word: "disabled in config.toml", fg: "text_dim" };
  }
}

type Entry =
  | { kind: "provider"; id: AccountProviderName; name: string; method: string }
  | { kind: "local" }
  | { kind: "discord" };

const ENTRIES: Entry[] = [
  ...PROVIDERS.map((p): Entry => ({ kind: "provider", ...p })),
  { kind: "local" },
  { kind: "discord" },
];

const entryId = (e: Entry) => (e.kind === "provider" ? e.id : e.kind);

/** `Spotify · official API` for `spotify-api` (toasts about a provider). */
export function providerName(id: AccountProviderName): string {
  return PROVIDERS.find((p) => p.id === id)?.name ?? id;
}

/** Open Accounts with the cursor on provider `id` (Enter there logs in). */
export function openAccount(s: Store, id: AccountProviderName): void {
  s.goView({ id: "accounts", arg: "" });
  const at = s.rows().findIndex((r) => r.type === "item" && r.id === id);
  if (at >= 0) s.cursor().cur = at;
}
const entryName = (e: Entry) =>
  e.kind === "provider" ? e.name : e.kind === "local" ? "Local library" : "Discord presence";

const providerOf = (s: Store, id: AccountProviderName) => s.d.providers.find((p) => p.id === id);

function localWord(s: Store): string {
  const st = stats(s).data;
  if (!st) return s.config.library.root;
  return `${st.root} · ${st.files.toLocaleString("en-US")} files${st.scanning ? " · scanning…" : ""}`;
}

/** spotify-api plays the audio (`sources.spotify.enabled` on): the line saying so, and why it can't play if it can't. */
function spotifySourceLine(s: Store): Seg {
  const sp = s.config.sources.spotify;
  const problem = s.spotifySource().data?.problem;
  const via = `Audio source: Spotify via ${ENGINE_NAME[sp.engine]}`;
  return problem
    ? { text: `${via} — ${problem} · YT Music plays meanwhile`, fg: "warn" }
    : { text: via, fg: "text_dim" };
}

function status(s: Store, e: Entry): Status {
  if (e.kind === "provider") {
    if (logins(s).has(e.id)) return { glyph: s.glyphs.half, word: "logging in…", fg: "accent" };
    const st = providerStatus(s, providerOf(s, e.id));
    if (e.id !== "spotify-api" || !s.config.sources.spotify.enabled) return st;
    if (s.spotifySource().data?.problem)
      return { glyph: s.glyphs.warn, word: `${st.word} · source can’t play`, fg: "warn" };
    return { ...st, word: `${st.word} · audio source` };
  }
  if (e.kind === "local") return { glyph: s.glyphs.on, word: localWord(s), fg: "ok" };
  return discordStatus(s);
}

/** `◆ connected`, `◇ private mode`, `○ waiting for Discord`, `○ off`. */
function discordStatus(s: Store): Status {
  const g = s.glyphs;
  switch (s.d.discord?.state) {
    case "connected":
      return { glyph: g.dia, word: "connected", fg: "ok" };
    case "private":
      return { glyph: g.diaOff, word: "private mode · presence hidden", fg: "text_dim" };
    case "searching":
      return { glyph: g.off, word: "waiting for Discord", fg: "text_dim" };
    case "off":
      return { glyph: g.off, word: "off", fg: "text_dim" };
    case undefined:
      return { glyph: g.warn, word: "unknown · wvd didn’t answer", fg: "warn" };
  }
}

/** What Discord shows now, or why it shows nothing. */
function discordShowing(s: Store): string {
  const d = s.d.discord;
  if (d?.activity) return `Showing: ${d.activity.details} · ${d.activity.state}`;
  switch (d?.state) {
    case "connected":
      return "Showing: nothing right now (paused, stopped or blocklisted)";
    case "private":
      return "Showing: nothing until private mode is turned off";
    case "searching":
      return "Showing: nothing until Discord runs";
    default:
      return "Showing: nothing";
  }
}

function row(s: Store, e: Entry, w: number): Row {
  const c1 = Math.min(30, Math.floor(w * 0.5));
  const st = status(s, e);
  const segs: Seg[] = [
    { text: entryName(e), w: c1, bold: true },
    { text: `${st.glyph} ${st.word}`, fg: st.fg },
  ];
  return { type: "item", id: entryId(e), segs, match: entryName(e) };
}

const entryOf = (r: SelectableRow | undefined) =>
  r?.type === "item" ? ENTRIES.find((e) => entryId(e) === r.id) : undefined;

function detail(s: Store, e: Entry): Seg[][] {
  const name: Seg = { text: entryName(e), bold: true };
  if (e.kind === "local") {
    return [
      [name],
      [{ text: `Method: ${localWord(s)}`, fg: "text_dim" }],
      [{ text: "Roles: library · audio source", fg: "text_dim" }],
      [{ text: "Enter: rescan the library", fg: "accent" }],
    ];
  }
  if (e.kind === "discord") {
    const st = discordStatus(s);
    const on = s.d.discord?.enabled;
    return [
      [name],
      [{ text: "Method: local IPC · discord-ipc socket", fg: "text_dim" }],
      [{ text: `State: ${st.glyph} ${st.word}`, fg: "text_dim" }],
      [{ text: discordShowing(s), fg: "text_dim" }],
      [{ text: `Enter: turn presence ${on === false ? "on" : "off"}`, fg: "accent" }],
    ];
  }
  const p = providerOf(s, e.id);
  const account = p?.account?.name
    ? [{ text: ` · ${p.account.name}`, fg: "text_dim" as Color }]
    : [];
  const roles = p?.roles.length ? p.roles.map((r) => ROLE_LABEL[r]).join(" · ") : "none yet";
  let action: Seg;
  if (logins(s).has(e.id)) action = { text: "Logging in… — Del: cancel", fg: "accent" };
  else if (p?.state === "ok") action = { text: "Enter: log out", fg: "accent" };
  else if (p?.state === "expiring") {
    const { word } = providerStatus(s, p);
    const what = word === "login expired" ? "Login expired" : `Refresh token ${word}`;
    action = { text: `${what} — Enter: log in again`, fg: "warn" };
  } else if (p?.message && p.state !== "anonymous")
    action = { text: `${p.message} — Enter: log in`, fg: "warn" };
  else action = { text: "Enter: log in", fg: "accent" };
  return [
    [name, ...account],
    [{ text: `Method: ${e.method}`, fg: "text_dim" }],
    [{ text: `Roles: ${roles}`, fg: "text_dim" }],
    ...(e.id === "spotify-api" && s.config.sources.spotify.enabled ? [[spotifySourceLine(s)]] : []),
    [action],
  ];
}

function clientEnv(s: Store): NonNullable<Params<"providers.login.begin">["env"]> {
  const env = s.deps.env ?? {};
  const out: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  for (const k of ENV_KEYS) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

/** Ask which browser to read the login from; `why` says what went wrong with the last one. */
function askBrowser(
  s: Store,
  e: Extract<Entry, { kind: "provider" }>,
  browsers: BrowserName[],
  why = "",
): void {
  s.openDialog(
    chooseDialog({
      title: `Log in to ${e.name}`,
      text: `${why ? `${why}\n\n` : ""}Which browser are you logged in with?`,
      options: browsers.map(browserLabel),
      onPick(st, i) {
        const browser = browsers[i]!;
        login(st, e, { browser, others: browsers.filter((b) => b !== browser) });
      },
    }),
  );
}

/**
 * Start a login with the provider's default method and follow it without blocking the UI. The daemon reads it from the
 * user's default browser; when that has none, or it can't tell which browser that is, the user picks one.
 */
function login(
  s: Store,
  e: Extract<Entry, { kind: "provider" }>,
  from?: { browser: BrowserName; others: BrowserName[] },
): void {
  const active = logins(s);
  if (active.has(e.id)) {
    s.toast(`Waiting for the ${e.name} login — Del cancels it`);
    return;
  }
  active.set(e.id, "");
  s.invalidate();
  const finish = () => {
    active.delete(e.id);
    s.invalidate();
  };
  void (async () => {
    let view: LoginView | undefined;
    try {
      view = await s.request("providers.login.begin", {
        provider: e.id,
        env: clientEnv(s),
        ...(from ? { browser: from.browser } : {}),
      });
    } catch (err) {
      const canceled = !active.has(e.id);
      finish();
      if (canceled) return;
      if (err instanceof RpcError && err.code === RpcCode.AMBIGUOUS)
        askBrowser(s, e, (err.data as { choices: BrowserName[] }).choices);
      else s.toast(errorText(err), "error");
      return;
    }
    const others = from?.others ?? view.otherBrowsers ?? [];
    // Canceled while begin was in flight.
    if (!active.has(e.id)) {
      void s.call("providers.login.cancel", { loginId: view.loginId }, { quiet: true });
      return;
    }
    active.set(e.id, view.loginId);
    if (view.warning) s.toast(view.warning, "warn");
    if (view.state === "pending") {
      if (view.url) {
        const copied = s.deps.copy?.(view.url) ?? false;
        s.toast(`Open ${view.url} to log in${copied ? " (copied to the clipboard)" : ""}`);
      }
      s.toast(view.message ?? `Logging in to ${e.name}…`);
    }
    while (view?.state === "pending" && active.get(e.id) === view.loginId)
      view = await s.call("providers.login.poll", { loginId: view.loginId, waitMs: POLL_MS });
    finish();
    if (!view) return;
    if (view.state === "done")
      s.toast(
        `Logged in to ${e.name}${view.account?.name ? ` as ${view.account.name}` : ""} · pulling the library in the background`,
      );
    else if (view.state === "failed" && others.length > 0 && !s.ui.overlay)
      askBrowser(s, e, others, view.error);
    else if (view.state === "failed")
      s.toast(`${e.name} login failed: ${view.error ?? "unknown error"}`, "error");
    else if (view.state === "canceled") s.toast(`${e.name} login canceled`);
    void s.refetchNow("providers");
  })().catch((err: unknown) => {
    finish();
    s.toast(errorText(err), "error");
  });
}

function cancelLogin(s: Store, e: Extract<Entry, { kind: "provider" }>): boolean {
  const active = logins(s);
  const id = active.get(e.id);
  if (id === undefined) return false;
  active.delete(e.id);
  s.invalidate();
  if (id) void s.call("providers.login.cancel", { loginId: id });
  s.toast(`${e.name} login canceled`);
  return true;
}

function logout(s: Store, e: Extract<Entry, { kind: "provider" }>): void {
  s.openDialog(
    confirmDialog({
      title: "Log out",
      lines: [[{ text: `Log out of ${e.name}?`, bold: true }]],
      prompt: "↵ log out · Esc cancel",
      onYes(st) {
        void st.call("providers.logout", { provider: e.id }).then((p) => {
          if (!p) return;
          st.toast(LOGOUT_TOAST[e.id]);
          void st.refetchNow("providers");
        });
      },
    }),
  );
}

function rescan(s: Store): void {
  s.toast(`Scanning ${stats(s).data?.root ?? s.config.library.root}…`);
  void s.call("library.scan", {}).then(async (r) => {
    if (!r) return;
    s.refresh("library");
    const st = await s.call("library.stats", {}, { quiet: true });
    const files = st ? ` · ${st.files.toLocaleString("en-US")} files` : "";
    const changes = [
      r.added ? `${r.added} new` : "",
      r.updated ? `${r.updated} updated` : "",
      r.removed ? `${r.removed} removed` : "",
    ].filter(Boolean);
    s.toast(`Library rescanned${files}${changes.length ? ` (${changes.join(", ")})` : ""}`);
    if (r.errors.length)
      s.toast(`${r.errors.length} files couldn’t be read — see wv daemon logs`, "warn");
  });
}

export const accountsView: ViewDef = {
  id: "accounts",
  kind: "list",
  title: () => "Accounts",
  crumb: () => ["Accounts"],
  rows({ store }) {
    const w = store.geo().iw;
    return ENTRIES.map((e) => row(store, e, w));
  },
  foot: () => "Enter: log in / log out · tokens live in the OS keyring",
  detail(r, { store }) {
    const e = entryOf(r);
    return e ? detail(store, e) : [];
  },
  enter({ store }) {
    void store.refetchNow("providers");
    void store.refetchNow("discord");
    stats(store);
    if (store.config.sources.spotify.enabled) store.spotifySource(true);
  },
  open(r, { store }) {
    const e = entryOf(r);
    if (!e) return false;
    if (e.kind === "local") rescan(store);
    else if (e.kind === "discord")
      store.setDiscord({ enabled: store.d.discord?.enabled === false });
    else if (providerOf(store, e.id)?.state === "ok") logout(store, e);
    else login(store, e);
    return true;
  },
  onAction(action, _n, { store }) {
    if (action !== "remove") return false;
    const e = entryOf(store.currentRow());
    if (e?.kind === "provider") cancelLogin(store, e);
    return true;
  },
};
