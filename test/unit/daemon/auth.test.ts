import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../../../src/core/config/load.ts";
import type { Config } from "../../../src/core/config/schema.ts";
import { nullLogger } from "../../../src/core/log.ts";
import type { SecretStore } from "../../../src/core/secrets.ts";
import {
  type AuthDeps,
  AuthManager,
  type SpotifyApiProvider,
  type YtMusicAccount,
} from "../../../src/daemon/auth/manager.ts";
import { openDb } from "../../../src/db/index.ts";
import { listPlaylists, replacePlaylists } from "../../../src/db/repo/playlists.ts";
import { RpcCode } from "../../../src/ipc/errors.ts";
import type { ProviderView } from "../../../src/ipc/protocol.ts";
import { ProviderError } from "../../../src/providers/errors.ts";
import type { PkceLogin, SpotifyApiTokens } from "../../../src/providers/spotify-api/pkce.ts";
import type { AccountProvider, AccountProviderId } from "../../../src/providers/types.ts";
import type { ImportBrowsers } from "../../../src/tools/browsers.ts";
import type { Cookie } from "../../../src/tools/cookies.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function memorySecrets(): SecretStore & { data: Record<string, string> } {
  const data: Record<string, string> = {};
  return {
    backend: "file",
    data,
    get: async (n) => data[n] ?? null,
    set: async (n, v) => {
      data[n] = v;
    },
    delete: async (n) => {
      const had = n in data;
      delete data[n];
      return had;
    },
  };
}

function fakeProvider(
  id: AccountProviderId,
  account: () => Promise<{ name: string }>,
): AccountProvider {
  const empty = async () => ({ items: [], next: null });
  return {
    id,
    service: id === "ytmusic" ? "ytmusic" : "spotify",
    account,
    myPlaylists: empty,
    playlist: async () => null,
    playlistItems: empty,
    likedTracks: empty,
    setLiked: async () => {},
    playlistAdd: async () => {},
    playlistRemove: async () => {},
    searchTracks: async () => [],
  };
}

function tokens(issuedAt = NOW): SpotifyApiTokens {
  return {
    clientId: "cid",
    accessToken: "at",
    refreshToken: "rt",
    expiresAt: NOW + 3600_000,
    issuedAt,
    scope: "user-library-read",
  };
}

interface Harness {
  auth: AuthManager;
  secrets: ReturnType<typeof memorySecrets>;
  events: ProviderView[];
  logins: string[];
  pkce: { resolve: (t: SpotifyApiTokens) => void; completed: string[]; canceled: boolean };
  ytCookies: (Cookie[] | null)[];
  streamCookies: (Cookie[] | null)[];
  db: ReturnType<typeof openDb>;
}

function harness(
  opts: {
    config?: (c: Config) => void;
    webAccount?: () => Promise<{ name: string }>;
    ytAccount?: () => Promise<{ name: string }>;
    browserCookies?: Cookie[];
    browsers?: ImportBrowsers;
    now?: () => number;
  } = {},
): Harness {
  const config = structuredClone(defaultConfig);
  config.providers.spotify_api.enabled = true;
  config.providers.spotify_api.client_id = "cid";
  opts.config?.(config);
  const secrets = memorySecrets();
  const events: ProviderView[] = [];
  const logins: string[] = [];
  const ytCookies: (Cookie[] | null)[] = [];
  const streamCookies: (Cookie[] | null)[] = [];
  const pkce = {
    resolve: (_: SpotifyApiTokens) => {},
    completed: [] as string[],
    canceled: false,
  };
  const yt: YtMusicAccount = {
    ...fakeProvider("ytmusic", opts.ytAccount ?? (async () => ({ name: "YT User" }))),
    setCookies: async (c) => {
      ytCookies.push(c);
    },
  };
  const deps: AuthDeps = {
    spotifyWeb: () =>
      fakeProvider("spotify-web", opts.webAccount ?? (async () => ({ name: "Web User" }))),
    spotifyApi: (t) =>
      ({
        ...fakeProvider("spotify-api", async () => ({ name: "Api User" })),
        tokens: () => t,
      }) satisfies SpotifyApiProvider,
    startPkce: async (): Promise<PkceLogin> => {
      const { promise, resolve } = Promise.withResolvers<SpotifyApiTokens>();
      pkce.resolve = resolve;
      return {
        url: "https://accounts.spotify.com/authorize?x",
        redirectUri: "http://127.0.0.1:8000/callback",
        result: promise,
        complete: async (u) => {
          pkce.completed.push(u);
          resolve(tokens());
        },
        cancel: () => {
          pkce.canceled = true;
        },
      };
    },
    browserLogin: async () => opts.browserCookies ?? [],
    importCookies: async () => opts.browserCookies ?? [],
    importBrowsers: async () => opts.browsers ?? { preferred: "helium", found: ["helium"] },
  };
  const db = openDb(":memory:", { log: nullLogger });
  const auth = new AuthManager({
    db,
    log: nullLogger,
    config,
    secrets,
    ytmusic: yt,
    streams: { setCookies: (c) => void streamCookies.push(c) },
    deps,
    emit: (_, v) => void events.push(v),
    onLogin: (s) => void logins.push(s),
    syncedAt: () => null,
    now: opts.now ?? (() => NOW),
  });
  return { auth, secrets, events, logins, pkce, ytCookies, streamCookies, db };
}

const SP_DC: Cookie = {
  name: "sp_dc",
  value: "secret-cookie",
  domain: ".spotify.com",
  path: "/",
  expires: 0,
  secure: true,
  httpOnly: true,
};

describe("AuthManager logins", () => {
  test("paste: verifies, stores the cookie and starts a pull", async () => {
    const h = harness();
    const v = await h.auth.begin({
      provider: "spotify-web",
      method: "paste",
      secret: "abc",
      env: {},
    });
    const done = await h.auth.poll(v.loginId, 1000);
    expect(done).toEqual(expect.objectContaining({ state: "done", account: { name: "Web User" } }));
    expect(JSON.parse(h.secrets.data["spotify-web:cookies"]!)).toEqual([
      expect.objectContaining({ name: "sp_dc", value: "abc", domain: ".spotify.com" }),
    ]);
    expect(h.logins).toEqual(["spotify"]);
    expect(h.auth.view("spotify-web")).toEqual(
      expect.objectContaining({ state: "ok", roles: ["library"], account: { name: "Web User" } }),
    );
  });

  test("the spotify-web terms warning is shown on the first login only", async () => {
    const h = harness();
    const a = await h.auth.begin({
      provider: "spotify-web",
      method: "paste",
      secret: "x",
      env: {},
    });
    const b = await h.auth.begin({
      provider: "spotify-web",
      method: "paste",
      secret: "y",
      env: {},
    });
    expect(a.warning).toContain("terms");
    expect(b.warning).toBeUndefined();
  });

  test("cookies the service rejects fail the login and aren't stored", async () => {
    const h = harness({
      webAccount: async () => {
        throw new ProviderError("spotify-web", "auth", "anonymous token");
      },
    });
    const v = await h.auth.begin({ provider: "spotify-web", method: "browser", env: {} });
    expect(v.state).toBe("pending");
    const done = await h.auth.poll(v.loginId, 1000);
    expect(done.state).toBe("failed");
    expect(done.error).toContain("didn't accept the login");
    expect(h.secrets.data).toEqual({});
    expect(h.logins).toEqual([]);
  });

  test("ytmusic import switches the shared session and the stream resolver to the new cookies", async () => {
    const yt: Cookie[] = ["SAPISID", "__Secure-3PAPISID", "SID", "HSID", "SSID"].map((name) => ({
      ...SP_DC,
      name,
      domain: ".youtube.com",
    }));
    const h = harness({ browserCookies: yt });
    const v = await h.auth.begin({ provider: "ytmusic", env: {} });
    expect(v.method).toBe("import");
    expect((await h.auth.poll(v.loginId, 1000)).state).toBe("done");
    expect(h.ytCookies).toEqual([yt]);
    expect(h.streamCookies).toEqual([yt]);
    expect(h.auth.view("ytmusic").roles).toEqual(["metadata", "source", "library"]);
  });

  test("imports from the default browser and offers the others; asks when it can't tell; keeps to the last one", async () => {
    const yt: Cookie[] = [{ ...SP_DC, name: "SAPISID", domain: ".youtube.com" }];
    const browsers: ImportBrowsers = {
      preferred: "firefox",
      found: ["chrome", "firefox", "brave"],
    };
    const h = harness({ browserCookies: yt, browsers });
    const begin = (browser?: "chrome") =>
      h.auth.begin({ provider: "ytmusic", env: {}, ...(browser ? { browser } : {}) });

    const usual = await begin();
    expect(usual).toMatchObject({ browser: "firefox", otherBrowsers: ["chrome", "brave"] });
    await h.auth.poll(usual.loginId, 1000);
    await h.auth.logout("ytmusic");

    browsers.preferred = null;
    await expect(begin()).rejects.toMatchObject({
      code: RpcCode.AMBIGUOUS,
      data: { choices: ["chrome", "firefox", "brave"] },
    });
    // The user's pick stands without offering others, and the next login starts with it.
    const picked = await begin("chrome");
    expect(picked.otherBrowsers).toBeUndefined();
    await h.auth.poll(picked.loginId, 1000);
    expect(await begin()).toMatchObject({ browser: "chrome", otherBrowsers: ["firefox", "brave"] });
  });

  test("without any browser the login says so and how to go on", async () => {
    const h = harness({ browsers: { preferred: null, found: [] } });
    await expect(h.auth.begin({ provider: "ytmusic", env: {} })).rejects.toMatchObject({
      code: RpcCode.DEPENDENCY_MISSING,
      data: { hint: "wv login ytmusic --method paste" },
    });
  });

  test("an expired imported login is imported again once, then asks for a login", async () => {
    const yt: Cookie[] = ["SAPISID", "__Secure-3PAPISID", "SID", "HSID", "SSID"].map((name) => ({
      ...SP_DC,
      name,
      domain: ".youtube.com",
    }));
    let now = NOW;
    const h = harness({ browserCookies: yt, now: () => now });
    const v = await h.auth.begin({
      provider: "ytmusic",
      browser: "firefox",
      profile: "work",
      env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus" },
    });
    await h.auth.poll(v.loginId, 1000);
    expect(h.logins).toEqual(["ytmusic"]);

    // A library call and yt-dlp notice at the same time: one import, and nobody is asked to log in.
    h.auth.authFailed("ytmusic", new ProviderError("ytmusic", "auth", "signed out"));
    h.auth.authFailed("ytmusic", new Error("YouTube signed the stored login out"));
    expect(h.auth.view("ytmusic").state).toBe("error");
    await Bun.sleep(10);
    expect(h.auth.view("ytmusic").state).toBe("ok");
    expect(h.ytCookies).toHaveLength(2);
    expect(h.logins).toEqual(["ytmusic", "ytmusic"]);

    // Within 10 minutes a second expiry doesn't re-import: the browser's login is probably gone too.
    now += 5 * 60_000;
    h.auth.authFailed("ytmusic", new ProviderError("ytmusic", "auth", "signed out"));
    await Bun.sleep(10);
    expect(h.auth.view("ytmusic").state).toBe("needs-login");
    expect(h.ytCookies).toHaveLength(2);
  });

  test("cookies rotated by yt-dlp replace the stored login; other domains are dropped", async () => {
    const yt: Cookie[] = ["SAPISID", "__Secure-3PAPISID", "SID", "HSID", "SSID"].map((name) => ({
      ...SP_DC,
      name,
      domain: ".youtube.com",
    }));
    const h = harness({ browserCookies: yt });
    const v = await h.auth.begin({ provider: "ytmusic", env: {} });
    await h.auth.poll(v.loginId, 1000);
    const rotated = [
      ...yt.map((c) => (c.name === "SID" ? { ...c, value: "rotated" } : c)),
      { ...SP_DC, name: "NID", domain: ".google.com" },
    ];
    await h.auth.cookiesRotated("ytmusic", rotated);
    const stored = JSON.parse(h.secrets.data["ytmusic:cookies"]!) as Cookie[];
    expect(stored.find((c) => c.name === "SID")?.value).toBe("rotated");
    expect(stored.some((c) => c.domain === ".google.com")).toBe(false);
    expect(h.ytCookies.at(-1)).toEqual(stored);
  });

  test("paste and browser logins aren't re-imported", async () => {
    const h = harness();
    const v = await h.auth.begin({
      provider: "spotify-web",
      method: "paste",
      secret: "abc",
      env: {},
    });
    await h.auth.poll(v.loginId, 1000);
    h.auth.authFailed("spotify-web", new ProviderError("spotify-web", "auth", "dead"));
    expect(h.auth.view("spotify-web").state).toBe("needs-login");
  });

  test("a rejected ytmusic login restores the previous session", async () => {
    let ok = true;
    const h = harness({
      ytAccount: async () => {
        if (ok) return { name: "Old" };
        throw new ProviderError("ytmusic", "auth", "signed out");
      },
      browserCookies: [{ ...SP_DC, name: "SAPISID", domain: ".youtube.com" }],
    });
    h.secrets.data["ytmusic:cookies"] = JSON.stringify([
      { ...SP_DC, name: "OLD", domain: ".youtube.com" },
    ]);
    await h.auth.init();
    ok = false;
    const v = await h.auth.begin({ provider: "ytmusic", method: "browser", env: {} });
    expect((await h.auth.poll(v.loginId, 1000)).state).toBe("failed");
    expect(h.ytCookies.at(-1)).toEqual([expect.objectContaining({ name: "OLD" })]);
    expect(JSON.parse(h.secrets.data["ytmusic:cookies"]!)[0].name).toBe("OLD");
  });

  test("oauth: the loopback result stores the tokens; a pasted redirect URL completes it too", async () => {
    const h = harness();
    const v = await h.auth.begin({ provider: "spotify-api", env: {} });
    expect(v).toEqual(expect.objectContaining({ method: "oauth", state: "pending" }));
    expect(v.url).toStartWith("https://accounts.spotify.com/");
    const done = await h.auth.complete(v.loginId, "http://127.0.0.1:8000/callback?code=c&state=s");
    expect(done.state).toBe("done");
    expect(h.pkce.completed).toHaveLength(1);
    expect(JSON.parse(h.secrets.data["spotify-api:tokens"]!).refreshToken).toBe("rt");
  });

  test("oauth without a Client ID explains how to get one", async () => {
    const h = harness({ config: (c) => void (c.providers.spotify_api.client_id = "") });
    await expect(h.auth.begin({ provider: "spotify-api", env: {} })).rejects.toThrow(/Client ID/);
  });

  test("a disabled provider can't log in", async () => {
    const h = harness({ config: (c) => void (c.providers.spotify_api.enabled = false) });
    await expect(h.auth.begin({ provider: "spotify-api", env: {} })).rejects.toThrow(/disabled/);
  });

  test("a new login replaces a pending one; cancel stops it", async () => {
    const h = harness();
    const a = await h.auth.begin({ provider: "spotify-api", env: {} });
    const b = await h.auth.begin({ provider: "spotify-api", env: {} });
    expect((await h.auth.poll(a.loginId, 0)).state).toBe("canceled");
    expect(h.auth.cancel(b.loginId).state).toBe("canceled");
    expect(h.pkce.canceled).toBe(true);
  });
});

describe("AuthManager state", () => {
  test("stored credentials load at init; invalid_grant discards the API tokens and asks for a login", async () => {
    const h = harness();
    h.secrets.data["spotify-api:tokens"] = JSON.stringify(tokens());
    await h.auth.init();
    expect(h.auth.view("spotify-api").state).toBe("ok");
    h.auth.authFailed("spotify-api", new ProviderError("spotify-api", "auth", "invalid_grant"));
    const v = h.auth.view("spotify-api");
    expect(v.state).toBe("needs-login");
    expect(v.message).toContain("wv login spotify --api");
    await Bun.sleep(0);
    expect(h.secrets.data["spotify-api:tokens"]).toBeUndefined();
    expect(h.auth.active("spotify")).toBeNull();
    expect(h.events.at(-1)?.state).toBe("needs-login");
  });

  test("an API login past day 165 reads as expiring", async () => {
    const h = harness();
    h.secrets.data["spotify-api:tokens"] = JSON.stringify(tokens(NOW - 170 * DAY));
    await h.auth.init();
    const v = h.auth.view("spotify-api");
    expect(v.state).toBe("expiring");
    expect(v.message).toMatch(/expires in 10 days/);
    expect(v.loginExpiresAt).toBe(NOW - 170 * DAY + 180 * DAY);
  });

  test("spotify-web serves the library before spotify-api, and the API takes over when the web login dies", async () => {
    const h = harness();
    h.secrets.data["spotify-web:cookies"] = JSON.stringify([SP_DC]);
    h.secrets.data["spotify-api:tokens"] = JSON.stringify(tokens());
    await h.auth.init();
    expect(h.auth.active("spotify")?.id).toBe("spotify-web");
    h.auth.authFailed("spotify-web", new ProviderError("spotify-web", "auth", "dead"));
    expect(h.auth.active("spotify")?.id).toBe("spotify-api");
    expect(h.auth.view("spotify-api").roles).toEqual(["library"]);
  });

  test("corrupt stored credentials read as an error, not a crash", async () => {
    const h = harness();
    h.secrets.data["spotify-web:cookies"] = "{not json";
    await h.auth.init();
    expect(h.auth.view("spotify-web").state).toBe("error");
  });

  test("logout keeps a service's library while another provider still serves it", async () => {
    const h = harness();
    h.secrets.data["spotify-web:cookies"] = JSON.stringify([SP_DC]);
    h.secrets.data["spotify-api:tokens"] = JSON.stringify(tokens());
    await h.auth.init();
    replacePlaylists(h.db, "spotify", "spotify-web", [
      { provider: "spotify", id: "p", name: "P", writable: true },
    ]);
    await h.auth.logout("spotify-web");
    expect(listPlaylists(h.db, "spotify")).toHaveLength(1);
    await h.auth.logout("spotify-api");
    expect(listPlaylists(h.db, "spotify")).toHaveLength(0);
    expect(h.secrets.data).toEqual({});
  });

  test("YouTube Music without a login is anonymous, not broken", async () => {
    const h = harness();
    await h.auth.init();
    const v = h.auth.view("ytmusic");
    expect(v.state).toBe("anonymous");
    expect(v.roles).toEqual(["metadata", "source"]);
    expect(h.auth.view("spotify-web").state).toBe("needs-login");
  });

  test("ytmusic logout drops the cookies from the session and the stream resolver", async () => {
    const h = harness();
    h.secrets.data["ytmusic:cookies"] = JSON.stringify([
      { ...SP_DC, name: "SAPISID", domain: ".youtube.com" },
    ]);
    await h.auth.init();
    await h.auth.logout("ytmusic");
    expect(h.ytCookies.at(-1)).toBeNull();
    expect(h.streamCookies.at(-1)).toBeNull();
    expect(h.auth.view("ytmusic").roles).toEqual(["metadata", "source"]);
  });
});
