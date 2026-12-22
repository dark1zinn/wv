import type { Database } from "bun:sqlite";
import type { Config } from "../../core/config/schema.ts";
import type { Logger } from "../../core/log.ts";
import type { SecretStore } from "../../core/secrets.ts";
import { kvDelete, kvDeletePrefix, kvGet, kvSet } from "../../db/repo/kv.ts";
import { type AccountService, forgetService } from "../../db/repo/playlists.ts";
import { RpcCode, RpcError } from "../../ipc/errors.ts";
import type { AuthState, LoginView, ProviderView } from "../../ipc/protocol.ts";
import type { SpotifyPlayerApi } from "../engine/spotify.ts";
import type { BrowserName, LoginMethod, ParsedParams } from "../../ipc/schema.ts";
import {
  type PkceLogin,
  refreshExpiry,
  type SpotifyApiTokens,
} from "../../providers/spotify-api/pkce.ts";
import {
  type AccountInfo,
  type AccountProvider,
  type AccountProviderId,
  SECRET_NAME,
  SERVICE_OF,
} from "../../providers/types.ts";
import {
  COOKIE_TARGETS,
  type Cookie,
  type CookieTarget,
  missingCookies,
  parseCookieHeader,
  selectCookies,
} from "../../tools/cookies.ts";
import { browserLabel, type ImportBrowsers } from "../../tools/browsers.ts";
import { parseCookies, parseTokens } from "./credentials.ts";
import { isAuthFailure } from "./errors.ts";

/**
 * Accounts (PLAN §6.6): loads stored credentials into providers, runs login flows (browser window, browser-profile
 * import, paste, OAuth), tracks each provider's auth state, and logs out. Credentials live only in the secret store;
 * the providers get them in memory.
 */

/** Finished logins stay pollable this long. */
const LOGIN_KEEP_MS = 10 * 60_000;
/** A credential check (`account()`) that takes longer than this counts as an error, not a dead login. */
const VERIFY_TIMEOUT_MS = 30_000;
const WARNED_KV = "auth.warned.";
/** Where an imported login came from, so it can be imported again when it expires. */
const IMPORT_KV = "auth.import.";
/** An expired imported login is re-imported at most this often. */
const REIMPORT_EVERY_MS = 10 * 60_000;

const SPOTIFY_WEB_WARNING =
  "spotify-web uses Spotify's private web-player API with your session cookie. That goes against Spotify's terms, " +
  "can break without notice, and in the worst case gets the account flagged. wv keeps requests slow and never " +
  "shares the cookie.";

/**
 * Import is the default for both cookie logins: Spotify answers "Something went wrong" to logins in a
 * DevTools-controlled window (after its captcha), and Google may refuse them too.
 */
const DEFAULT_METHOD: Record<AccountProviderId, LoginMethod> = {
  "spotify-web": "import",
  "spotify-api": "oauth",
  ytmusic: "import",
};

const LABEL: Record<AccountProviderId, string> = {
  "spotify-web": "Spotify (web)",
  "spotify-api": "Spotify (API)",
  ytmusic: "YouTube Music",
};

/** The logged-in YouTube Music service: one session shared by search, library and the stream resolver. */
export interface YtMusicAccount extends AccountProvider {
  setCookies(cookies: Cookie[] | null): Promise<void>;
}

export interface CookieSink {
  setCookies(cookies: Cookie[] | null): void;
}

export interface SpotifyApiProvider extends AccountProvider {
  /** Remote control of the account's Spotify devices (Spotify as a source). */
  player?: SpotifyPlayerApi;
  tokens(): SpotifyApiTokens;
}

/** What the manager builds providers and runs logins with; injected so tests can fake every outside call. */
export interface AuthDeps {
  spotifyWeb(cookies: Cookie[]): AccountProvider;
  spotifyApi(
    tokens: SpotifyApiTokens,
    onTokens: (t: SpotifyApiTokens) => Promise<void>,
  ): SpotifyApiProvider;
  startPkce(o: { clientId: string; port: number }): Promise<PkceLogin>;
  browserLogin(o: {
    target: CookieTarget;
    browser?: BrowserName;
    env: Record<string, string | undefined>;
    signal: AbortSignal;
  }): Promise<Cookie[]>;
  importCookies(o: {
    target: CookieTarget;
    browser: BrowserName;
    profile?: string;
    env: Record<string, string | undefined>;
  }): Promise<Cookie[]>;
  /** The browsers an import can read when the user didn't name one. */
  importBrowsers(env: Record<string, string | undefined>): Promise<ImportBrowsers>;
}

export type Emit = (topic: "auth.changed", view: ProviderView) => void;

export interface AuthManagerOptions {
  db: Database;
  log: Logger;
  config: Config;
  secrets: SecretStore;
  ytmusic: YtMusicAccount | null;
  streams: CookieSink | null;
  deps: AuthDeps;
  emit: Emit;
  /** A login finished; the owner pulls that service's library. */
  onLogin: (service: AccountService) => void;
  /** A provider logged out; the owner drops that service's pulled library when nothing else serves it. */
  syncedAt: (service: AccountService) => number | null;
  now?: () => number;
}

interface Slot {
  id: AccountProviderId;
  service: AccountService;
  enabled: boolean;
  provider: AccountProvider | null;
  state: AuthState;
  account: AccountInfo | null;
  message?: string;
}

/** The browser profile an import login read, plus the client env needed to reach its keyring again. */
interface ImportSource {
  browser: BrowserName;
  profile?: string;
  env: Record<string, string>;
}

interface Login {
  view: LoginView;
  finished: Promise<void>;
  abort: AbortController;
  pkce?: PkceLogin;
  importSource?: ImportSource;
  /** Set when finished; the entry is dropped after LOGIN_KEEP_MS. */
  doneAt?: number;
}

function enabled(config: Config, id: AccountProviderId): boolean {
  switch (id) {
    case "spotify-web":
      return config.providers.spotify_web.enabled;
    case "spotify-api":
      return config.providers.spotify_api.enabled;
    case "ytmusic":
      return config.providers.ytmusic.enabled;
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} didn't answer in time`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class AuthManager {
  readonly #o: AuthManagerOptions;
  readonly #now: () => number;
  readonly #slots: Record<AccountProviderId, Slot>;
  readonly #logins = new Map<string, Login>();
  readonly #reimportedAt: Partial<Record<AccountProviderId, number>> = {};
  /** Imports under way. */
  readonly #reimporting = new Set<AccountProviderId>();

  constructor(opts: AuthManagerOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    const slot = (id: AccountProviderId): Slot => ({
      id,
      service: SERVICE_OF[id] as AccountService,
      enabled: enabled(opts.config, id),
      provider: null,
      state: loggedOutState(id, enabled(opts.config, id)),
      account: null,
    });
    this.#slots = {
      "spotify-web": slot("spotify-web"),
      "spotify-api": slot("spotify-api"),
      ytmusic: slot("ytmusic"),
    };
  }

  /** Load stored credentials into providers. Credentials are checked in the background (`verifyAll`). */
  async init(): Promise<void> {
    const { secrets, log, config } = this.#o;
    for (const s of Object.values(this.#slots)) {
      if (!s.enabled) continue;
      if (s.id === "ytmusic" && !config.providers.ytmusic.logged_in) continue;
      let raw: string | null;
      try {
        raw = await secrets.get(SECRET_NAME[s.id]);
      } catch (e) {
        s.state = "error";
        s.message = `can't read the stored login: ${message(e)}`;
        log.warn("secret read failed", { provider: s.id, error: e });
        continue;
      }
      if (raw === null) continue;
      try {
        await this.#activate(s, raw);
        s.state = "ok";
      } catch (e) {
        s.state = "error";
        s.message = message(e);
        log.warn("stored login unusable", { provider: s.id, error: e });
      }
    }
  }

  /** Build the provider for stored credentials (no network). Throws when they don't parse. */
  async #activate(s: Slot, raw: string): Promise<void> {
    const { deps, ytmusic, streams } = this.#o;
    switch (s.id) {
      case "spotify-web": {
        const cookies = parseCookies(raw);
        if (!cookies) throw new Error("stored Spotify cookies are corrupt; log in again");
        s.provider = deps.spotifyWeb(cookies);
        return;
      }
      case "spotify-api": {
        const tokens = parseTokens(raw);
        if (!tokens) throw new Error("stored Spotify tokens are corrupt; log in again");
        s.provider = deps.spotifyApi(tokens, (t) => this.#saveTokens(t));
        return;
      }
      case "ytmusic": {
        const cookies = parseCookies(raw);
        if (!cookies) throw new Error("stored YouTube Music cookies are corrupt; log in again");
        if (!ytmusic) throw new Error("YouTube Music is disabled");
        await ytmusic.setCookies(cookies);
        streams?.setCookies(cookies);
        s.provider = ytmusic;
        return;
      }
    }
  }

  async #saveTokens(t: SpotifyApiTokens): Promise<void> {
    try {
      await this.#o.secrets.set(SECRET_NAME["spotify-api"], JSON.stringify(t));
    } catch (e) {
      this.#o.log.error("can't store refreshed Spotify tokens", { error: e });
    }
  }

  /** Check every loaded provider's credentials against its service (staggered, in the background). */
  async verifyAll(): Promise<void> {
    for (const s of Object.values(this.#slots)) if (s.provider) await this.#verify(s);
  }

  async #verify(s: Slot): Promise<void> {
    const p = s.provider;
    if (!p) return;
    try {
      s.account = await withTimeout(p.account(), VERIFY_TIMEOUT_MS, LABEL[s.id]);
      this.#set(s, "ok");
    } catch (e) {
      if (isAuthFailure(e)) this.authFailed(s.id, e);
      else this.#set(s, "error", message(e));
    }
  }

  #set(s: Slot, state: AuthState, msg?: string) {
    const changed = s.state !== state || s.message !== msg;
    s.state = state;
    if (msg === undefined) delete s.message;
    else s.message = msg;
    if (changed) this.#o.emit("auth.changed", this.view(s.id));
  }

  /**
   * A provider reported dead credentials (PLAN §23): needs-login, no retries. An imported cookie login is first
   * imported again from the same browser profile (rate-limited): browsers rotate Google's session cookies, which
   * kills wv's copy (after 15–18 minutes when measured) while the browser itself stays logged in.
   */
  authFailed(id: AccountProviderId, e: Error): void {
    const s = this.#slots[id];
    // Library calls and yt-dlp may both notice; one import is enough.
    if (this.#reimporting.has(id)) return;
    this.#o.log.warn("login expired", { provider: id, error: e.message });
    // An `invalid_grant` refresh token can never work again (PLAN §6.4): discard it.
    if (id === "spotify-api") {
      s.provider = null;
      void this.#o.secrets.delete(SECRET_NAME[id]).catch(() => undefined);
    }
    const source = id === "spotify-api" ? null : this.#importSource(id);
    const now = this.#now();
    if (source && now - (this.#reimportedAt[id] ?? Number.NEGATIVE_INFINITY) >= REIMPORT_EVERY_MS) {
      this.#reimportedAt[id] = now;
      this.#set(
        s,
        "error",
        `the login expired; importing it again from ${browserLabel(source.browser)}`,
      );
      this.#reimporting.add(id);
      void this.#reimport(s, source).then((ok) => {
        this.#reimporting.delete(id);
        if (!ok) this.#set(s, "needs-login", expiredMessage(id, e));
      });
      return;
    }
    this.#set(s, "needs-login", expiredMessage(id, e));
  }

  #importSource(id: AccountProviderId): ImportSource | null {
    const raw = kvGet(this.#o.db, `${IMPORT_KV}${id}`);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as ImportSource;
    } catch {
      return null;
    }
  }

  async #reimport(s: Slot, source: ImportSource): Promise<boolean> {
    const { deps, log } = this.#o;
    try {
      const cookies = await deps.importCookies({
        target: COOKIE_TARGETS[s.id as "spotify-web" | "ytmusic"],
        browser: source.browser,
        ...(source.profile ? { profile: source.profile } : {}),
        env: { ...process.env, ...source.env },
      });
      const account = await this.#install(s, { cookies });
      if (!account) return false;
      log.info("login imported again", { provider: s.id, browser: source.browser });
      this.#set(s, "ok");
      this.#o.onLogin(s.service);
      return true;
    } catch (e) {
      log.warn("importing the login again failed", { provider: s.id, error: message(e) });
      return false;
    }
  }

  view(id: AccountProviderId): ProviderView {
    const s = this.#slots[id];
    const { config } = this.#o;
    const loggedIn = s.provider !== null && s.state !== "needs-login";
    const roles: ProviderView["roles"] = [];
    if (s.id === "ytmusic" && s.enabled) roles.push("metadata", "source");
    if (loggedIn && this.active(s.service) === s.provider) roles.push("library");
    const v: ProviderView = {
      id,
      service: s.service as ProviderView["service"],
      enabled: s.enabled,
      state: s.state,
      account: s.account,
      roles,
    };
    let state = s.state;
    let msg = s.message;
    if (s.id === "spotify-api" && s.provider && "tokens" in s.provider) {
      const exp = refreshExpiry((s.provider as SpotifyApiProvider).tokens(), this.#now());
      v.loginExpiresAt = exp.expiresAt;
      if (exp.warn && state === "ok") {
        state = "expiring";
        const days = Math.max(0, Math.ceil((exp.expiresAt - this.#now()) / 86_400_000));
        msg = `the login expires in ${days} day${days === 1 ? "" : "s"}; run ${loginCommand(id)}`;
      }
    }
    if (state === "anonymous" && msg === undefined) {
      msg = config.providers.ytmusic.logged_in
        ? "search and streaming work without an account; wv login ytmusic adds your library"
        : "logged-in use is off (providers.ytmusic.logged_in = false)";
    }
    v.state = state;
    if (msg !== undefined) v.message = msg;
    const at = this.#o.syncedAt(s.service);
    if (at !== null && loggedIn) v.syncedAt = at;
    return v;
  }

  list(): ProviderView[] {
    return (Object.keys(this.#slots) as AccountProviderId[]).map((id) => this.view(id));
  }

  /**
   * The provider that serves a service's library: the first logged-in one in `providers.metadata` order (spotify-web
   * before spotify-api by default), so a broken web session falls back to the official API (PLAN §27).
   */
  active(service: AccountService): AccountProvider | null {
    const order = [...this.#o.config.providers.metadata, "spotify-web", "spotify-api", "ytmusic"];
    for (const id of order) {
      if (id === "local") continue;
      const s = this.#slots[id as AccountProviderId];
      if (s.service === service && s.enabled && s.provider && s.state !== "needs-login")
        return s.provider;
    }
    return null;
  }

  /**
   * A logged-in provider of the service that can create playlists: the active one, else another (spotify-web may not
   * create playlists; spotify-api can).
   */
  creator(service: AccountService): AccountProvider | null {
    const active = this.active(service);
    if (active?.createPlaylist) return active;
    for (const s of Object.values(this.#slots)) {
      if (
        s.service === service &&
        s.enabled &&
        s.provider?.createPlaylist &&
        s.state !== "needs-login"
      )
        return s.provider;
    }
    return null;
  }

  /** Remote control of the account's Spotify devices; null without a working spotify-api login. */
  spotifyPlayer(): SpotifyPlayerApi | null {
    const s = this.#slots["spotify-api"];
    if (!s.enabled || !s.provider || s.state === "needs-login") return null;
    return (s.provider as SpotifyApiProvider).player ?? null;
  }

  /** One provider per logged-in service, for a library pull. */
  activeAll(services?: AccountService[]): AccountProvider[] {
    const want = services ?? (["spotify", "ytmusic"] as AccountService[]);
    return want.map((s) => this.active(s)).filter((p): p is AccountProvider => p !== null);
  }

  // ---- logins ----

  #prune() {
    const now = this.#now();
    for (const [id, l] of this.#logins)
      if (l.doneAt !== undefined && now - l.doneAt > LOGIN_KEEP_MS) this.#logins.delete(id);
  }

  #login(id: string): Login {
    this.#prune();
    const l = this.#logins.get(id);
    if (!l) throw new RpcError(RpcCode.NOT_FOUND, `no login ${id}`);
    return l;
  }

  async begin(p: ParsedParams<"providers.login.begin">): Promise<LoginView> {
    const s = this.#slots[p.provider];
    if (!s.enabled) {
      const key = p.provider.replace("-", "_");
      throw new RpcError(
        RpcCode.UNSUPPORTED,
        `${LABEL[p.provider]} is disabled; set providers.${key}.enabled = true (wv config edit)`,
      );
    }
    const method = p.method ?? DEFAULT_METHOD[p.provider];
    if (p.provider === "spotify-api" ? method !== "oauth" : method === "oauth") {
      throw new RpcError(
        RpcCode.INVALID_PARAMS,
        p.provider === "spotify-api"
          ? "the Spotify Web API logs in with OAuth only"
          : `${LABEL[p.provider]} logs in with browser, import or paste`,
      );
    }
    if (method === "paste" && !p.secret)
      throw new RpcError(RpcCode.INVALID_PARAMS, "paste needs the cookie value");
    const env = { ...process.env, ...p.env };
    const from = method === "import" ? await this.#importFrom(p, env) : null;
    // One login per provider: a new one replaces any still running.
    for (const l of this.#logins.values()) {
      if (l.view.provider === p.provider && l.view.state === "pending") this.#cancel(l);
    }

    const loginId = crypto.randomUUID();
    const view: LoginView = { loginId, provider: p.provider, method, state: "pending" };
    const warnKey = `${WARNED_KV}${p.provider}`;
    if (p.provider === "spotify-web" && kvGet(this.#o.db, warnKey) === null) {
      view.warning = SPOTIFY_WEB_WARNING;
      kvSet(this.#o.db, warnKey, String(this.#now()));
    }
    const abort = new AbortController();
    const login: Login = { view, abort, finished: Promise.resolve() };
    this.#logins.set(loginId, login);

    let capture: Promise<{ cookies?: Cookie[]; tokens?: SpotifyApiTokens }>;
    switch (method) {
      case "oauth": {
        const clientId = this.#o.config.providers.spotify_api.client_id;
        if (!clientId) {
          this.#logins.delete(loginId);
          throw new RpcError(
            RpcCode.INVALID_PARAMS,
            "no Spotify Client ID: create an app at https://developer.spotify.com/dashboard with redirect URI " +
              `http://127.0.0.1:${this.#o.config.providers.spotify_api.redirect_port}/callback, then ` +
              "set providers.spotify_api.client_id (wv config edit)",
          );
        }
        const pkce = await this.#o.deps.startPkce({
          clientId,
          port: this.#o.config.providers.spotify_api.redirect_port,
        });
        login.pkce = pkce;
        view.url = pkce.url;
        view.message = "Approve wv in the browser. Over SSH, paste the URL the browser ends up on.";
        capture = pkce.result.then((tokens) => ({ tokens }));
        break;
      }
      case "paste": {
        const target = COOKIE_TARGETS[p.provider as "spotify-web" | "ytmusic"];
        capture = Promise.resolve({ cookies: pastedCookies(p.provider, p.secret ?? "", target) });
        break;
      }
      case "browser": {
        const target = COOKIE_TARGETS[p.provider as "spotify-web" | "ytmusic"];
        view.url = target.loginUrl;
        view.message = "Log in in the browser window wv opened; it closes by itself afterwards.";
        capture = this.#o.deps
          .browserLogin({
            target,
            ...(p.browser ? { browser: p.browser } : {}),
            env,
            signal: abort.signal,
          })
          .then((cookies) => ({ cookies }));
        break;
      }
      case "import": {
        const target = COOKIE_TARGETS[p.provider as "spotify-web" | "ytmusic"];
        const { browser, others } = from!;
        view.browser = browser;
        if (others.length > 0) view.otherBrowsers = others;
        view.message = `Reading ${target.domains.join(", ")} cookies from ${browserLabel(browser)}…`;
        login.importSource = {
          browser,
          ...(p.profile ? { profile: p.profile } : {}),
          env: Object.fromEntries(
            Object.entries(p.env).filter((e): e is [string, string] => !!e[1]),
          ),
        };
        capture = this.#o.deps
          .importCookies({ target, browser, ...(p.profile ? { profile: p.profile } : {}), env })
          .then((cookies) => ({ cookies }));
        break;
      }
    }
    login.finished = capture
      .then((c) => this.#finish(s, login, c))
      .catch((e: unknown) => {
        if (view.state !== "pending") return;
        view.state = abort.signal.aborted ? "canceled" : "failed";
        view.error = message(e);
        delete view.message;
        this.#o.log.warn("login failed", { provider: p.provider, method, error: message(e) });
      })
      .finally(() => {
        login.doneAt = this.#now();
      });
    return { ...view };
  }

  /**
   * The browser to read a login from: the one the user named, the one the last login came from, or their default
   * browser. With several and no telling which, the client has to ask (AMBIGUOUS).
   */
  async #importFrom(
    p: ParsedParams<"providers.login.begin">,
    env: Record<string, string | undefined>,
  ): Promise<{ browser: BrowserName; others: BrowserName[] }> {
    if (p.browser) return { browser: p.browser, others: [] };
    const { preferred, found } = await this.#o.deps.importBrowsers(env);
    const last = this.#importSource(p.provider)?.browser;
    const browser = last && found.includes(last) ? last : preferred;
    if (browser) return { browser, others: found.filter((b) => b !== browser) };
    if (found.length === 0)
      throw new RpcError(
        RpcCode.DEPENDENCY_MISSING,
        "found no browser to read a login from (looked for those based on Chromium or Firefox)",
        { name: "browser", hint: `${loginCommand(p.provider)} --method paste` },
      );
    throw new RpcError(
      RpcCode.AMBIGUOUS,
      `several browsers here could have your login; pick one with --browser ${found.join("|")}`,
      { choices: found },
    );
  }

  /** Verify captured credentials, store them, and switch the provider over. */
  async #finish(
    s: Slot,
    login: Login,
    c: { cookies?: Cookie[]; tokens?: SpotifyApiTokens },
  ): Promise<void> {
    if (login.view.state !== "pending") return;
    const account = await this.#install(s, c, () => login.view.state === "pending");
    if (!account) return;
    const { db, log } = this.#o;
    if (login.importSource) kvSet(db, `${IMPORT_KV}${s.id}`, JSON.stringify(login.importSource));
    else kvDelete(db, `${IMPORT_KV}${s.id}`);
    delete this.#reimportedAt[s.id];
    login.view.state = "done";
    login.view.account = account;
    delete login.view.message;
    log.info("logged in", { provider: s.id, account: account.name });
    this.#set(s, "ok");
    this.#o.emit("auth.changed", this.view(s.id));
    this.#o.onLogin(s.service);
  }

  /**
   * Check credentials against the service, then store them and switch the provider to them. Returns the account,
   * or null when `wanted()` turned false meanwhile (the login was canceled); throws when the service rejects them.
   */
  async #install(
    s: Slot,
    c: { cookies?: Cookie[]; tokens?: SpotifyApiTokens },
    wanted: () => boolean = () => true,
  ): Promise<AccountInfo | null> {
    const { deps, secrets, ytmusic, streams } = this.#o;
    let provider: AccountProvider;
    let raw: string;
    let restore: (() => Promise<void>) | null = null;
    if (c.tokens) {
      raw = JSON.stringify(c.tokens);
      provider = deps.spotifyApi(c.tokens, (t) => this.#saveTokens(t));
    } else {
      const cookies = c.cookies ?? [];
      raw = JSON.stringify(cookies);
      if (s.id === "ytmusic") {
        if (!ytmusic) throw new Error("YouTube Music is disabled");
        const previous = s.provider ? await this.#storedCookies("ytmusic") : null;
        await ytmusic.setCookies(cookies);
        restore = () => ytmusic.setCookies(previous);
        provider = ytmusic;
      } else {
        provider = deps.spotifyWeb(cookies);
      }
    }
    let account: AccountInfo;
    try {
      account = await withTimeout(provider.account(), VERIFY_TIMEOUT_MS, LABEL[s.id]);
    } catch (e) {
      await restore?.();
      if (isAuthFailure(e))
        throw new Error(`${LABEL[s.id]} didn't accept the login (${e.message})`, { cause: e });
      throw e;
    }
    if (!wanted()) {
      await restore?.();
      return null;
    }
    await secrets.set(SECRET_NAME[s.id], raw);
    if (s.id === "ytmusic") streams?.setCookies(c.cookies ?? null);
    s.provider = provider;
    s.account = account;
    return account;
  }

  async #storedCookies(id: "spotify-web" | "ytmusic"): Promise<Cookie[] | null> {
    const raw = await this.#o.secrets.get(SECRET_NAME[id]).catch(() => null);
    return raw === null ? null : parseCookies(raw);
  }

  async poll(loginId: string, waitMs: number): Promise<LoginView> {
    const l = this.#login(loginId);
    if (l.view.state === "pending" && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        l.finished,
        new Promise<void>((r) => {
          timer = setTimeout(r, waitMs);
        }),
      ]);
      clearTimeout(timer);
    }
    return { ...l.view };
  }

  async complete(loginId: string, url: string): Promise<LoginView> {
    const l = this.#login(loginId);
    if (!l.pkce)
      throw new RpcError(RpcCode.INVALID_PARAMS, "only OAuth logins take a redirected URL");
    if (l.view.state === "pending") {
      try {
        await l.pkce.complete(url);
      } catch (e) {
        throw new RpcError(RpcCode.INVALID_PARAMS, message(e));
      }
      await l.finished;
    }
    return { ...l.view };
  }

  #cancel(l: Login) {
    if (l.view.state !== "pending") return;
    l.view.state = "canceled";
    delete l.view.message;
    l.abort.abort();
    l.pkce?.cancel();
  }

  cancel(loginId: string): LoginView {
    const l = this.#login(loginId);
    this.#cancel(l);
    return { ...l.view };
  }

  /**
   * yt-dlp came back with rotated YouTube session cookies (the copy wv holds dies once Google rotates it): keep the new
   * set in the keyring and the InnerTube session. The stream resolver already switched itself.
   */
  async cookiesRotated(id: "ytmusic", cookies: Cookie[]): Promise<void> {
    const s = this.#slots[id];
    if (!s.provider) return;
    const kept = selectCookies(cookies, COOKIE_TARGETS[id]);
    if (missingCookies(kept, COOKIE_TARGETS[id]).length > 0) return;
    try {
      await this.#o.secrets.set(SECRET_NAME[id], JSON.stringify(kept));
      await this.#o.ytmusic?.setCookies(kept);
      this.#o.log.debug("stored rotated cookies", { provider: id, count: kept.length });
    } catch (e) {
      this.#o.log.warn("can't store rotated cookies", { provider: id, error: message(e) });
    }
  }

  async logout(id: AccountProviderId): Promise<ProviderView> {
    const s = this.#slots[id];
    const { secrets, ytmusic, streams, db, log } = this.#o;
    for (const l of this.#logins.values()) if (l.view.provider === id) this.#cancel(l);
    await secrets.delete(SECRET_NAME[id]);
    kvDelete(db, `${IMPORT_KV}${id}`);
    if (id === "ytmusic") {
      await ytmusic?.setCookies(null);
      streams?.setCookies(null);
    }
    s.provider = null;
    s.account = null;
    // Another provider may still serve the same service (spotify-web and spotify-api); keep its data then.
    if (!this.active(s.service)) {
      forgetService(db, s.service);
      kvDeletePrefix(db, `sync.${s.service}.`);
    }
    log.info("logged out", { provider: id });
    this.#set(s, loggedOutState(id, s.enabled));
    return this.view(id);
  }

  close(): void {
    for (const l of this.#logins.values()) this.#cancel(l);
  }
}

/** The provider's own message plus how to log in again, unless the message already says it. */
function expiredMessage(id: AccountProviderId, e: Error): string {
  const cmd = loginCommand(id);
  return e.message.includes(cmd) ? e.message : `${e.message}; run ${cmd}`;
}

/** State without a login: YouTube Music still searches and streams anonymously (PLAN §6.5); the others need one. */
function loggedOutState(id: AccountProviderId, isEnabled: boolean): AuthState {
  if (!isEnabled) return "disabled";
  return id === "ytmusic" ? "anonymous" : "needs-login";
}

export function loginCommand(id: AccountProviderId): string {
  return id === "spotify-api"
    ? "wv login spotify --api"
    : id === "spotify-web"
      ? "wv login spotify"
      : "wv login ytmusic";
}

/** Cookies from a pasted value: a bare sp_dc value (Spotify) or a cookie header / `name=value; …` list. */
export function pastedCookies(
  provider: AccountProviderId,
  secret: string,
  target: CookieTarget,
): Cookie[] {
  const domain = target.domains[0] ?? "";
  const text = secret.trim();
  const cookies =
    provider === "spotify-web" && !text.includes("=")
      ? parseCookieHeader(`sp_dc=${text}`, domain)
      : parseCookieHeader(text, domain);
  const kept = selectCookies(cookies, target);
  const missing = missingCookies(kept, target);
  if (missing.length > 0) throw new Error(`the pasted cookies lack ${missing.join(", ")}`);
  return kept;
}
