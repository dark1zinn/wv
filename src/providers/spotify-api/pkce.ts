/**
 * Spotify Web API login: Authorization Code + PKCE over a loopback redirect (PLAN §6.4), plus the token-endpoint
 * call shared with the client's refresh.
 */
import { createHash } from "node:crypto";
import * as v from "valibot";
import { errorText, type FetchLike, parseRetryAfter } from "../../core/net/http.ts";
import { ProviderError } from "../errors.ts";

/** Scopes requested at login (PLAN §6.4). */
export const SPOTIFY_SCOPES: readonly string[] = [
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "user-read-recently-played",
  "user-top-read",
];

export const AUTHORIZE_URL = "https://accounts.spotify.com/authorize";
export const TOKEN_URL = "https://accounts.spotify.com/api/token";

/** What the keyring stores for `spotify-api` (`SECRET_NAME["spotify-api"]`). */
export interface SpotifyApiTokens {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms the access token expires. */
  expiresAt: number;
  /** Epoch ms of the original authorization; refreshes keep it (the refresh token dies 6 months after it). */
  issuedAt: number;
  /** Space-separated granted scopes. */
  scope: string;
}

const DAY_MS = 86_400_000;
/** Refresh tokens of Dashboard apps live 180 days from the authorization; refreshing doesn't extend them. */
const REFRESH_LIFETIME_MS = 180 * DAY_MS;
const REFRESH_WARN_AFTER_MS = 165 * DAY_MS;

/** When the refresh token dies (`issuedAt` + 180 days) and whether to warn about it (day 165 on, PLAN §6.4). */
export function refreshExpiry(
  tokens: Pick<SpotifyApiTokens, "issuedAt">,
  now: number,
): { expiresAt: number; warn: boolean } {
  return {
    expiresAt: tokens.issuedAt + REFRESH_LIFETIME_MS,
    warn: now - tokens.issuedAt >= REFRESH_WARN_AFTER_MS,
  };
}

const TokenResponseSchema = v.object({
  access_token: v.pipe(v.string(), v.minLength(1)),
  expires_in: v.pipe(v.number(), v.minValue(1)),
  refresh_token: v.optional(v.pipe(v.string(), v.minLength(1))),
  scope: v.optional(v.string()),
});
export type TokenResponse = v.InferOutput<typeof TokenResponseSchema>;

const TokenErrorSchema = v.object({
  error: v.string(),
  error_description: v.optional(v.string()),
});

/**
 * POSTs a form to the token endpoint. Failures become `ProviderError`s: 400/401 (`invalid_grant`, `invalid_client`,
 * …) → `auth`, 429 → `rate-limited`, network → `network`, anything else → `unavailable`.
 */
export async function postToken(
  fetchFn: FetchLike,
  form: URLSearchParams,
  now: number,
): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetchFn(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form,
    });
  } catch (e) {
    throw new ProviderError(
      "spotify-api",
      "network",
      `Spotify token request failed: ${errorText(e)}`,
      {
        cause: e,
      },
    );
  }
  const body: unknown = await res.json().catch(() => undefined);
  if (res.ok) {
    const parsed = v.safeParse(TokenResponseSchema, body);
    if (parsed.success) return parsed.output;
    throw new ProviderError(
      "spotify-api",
      "parse",
      "Spotify token response has an unexpected shape",
      {
        status: res.status,
      },
    );
  }
  const err = v.safeParse(TokenErrorSchema, body);
  const code = err.success ? err.output.error : `HTTP ${res.status}`;
  const detail =
    err.success && err.output.error_description ? ` (${err.output.error_description})` : "";
  if (res.status === 400 || res.status === 401) {
    const hint =
      code === "invalid_client"
        ? "check the Client ID in the Spotify Developer Dashboard"
        : "log in again with `wv login spotify --api`";
    throw new ProviderError(
      "spotify-api",
      "auth",
      `Spotify rejected the token request: ${code}${detail}; ${hint}`,
      {
        status: res.status,
      },
    );
  }
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), now);
    throw new ProviderError(
      "spotify-api",
      "rate-limited",
      "Spotify token endpoint rate limit (HTTP 429)",
      {
        status: 429,
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      },
    );
  }
  throw new ProviderError("spotify-api", "unavailable", `Spotify token request: ${code}${detail}`, {
    status: res.status,
  });
}

function randomBase64url(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** RFC 7636 S256 code challenge: base64url(SHA-256(verifier)), unpadded. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** A login in progress. */
export interface PkceLogin {
  /** Authorization URL to open in a browser (and print, for SSH sessions). */
  url: string;
  /** `http://127.0.0.1:<port>/callback`; the port may differ from the requested one if that was taken. */
  redirectUri: string;
  /** Settles once: the tokens, or a `ProviderError` (denied, state mismatch, timeout, cancel, token endpoint). */
  result: Promise<SpotifyApiTokens>;
  /**
   * Finishes the login from the final redirected URL pasted by the user (when the browser can't reach the loopback
   * server). Resolves when the login succeeded; rejects with the login's error, or without ending the login when the
   * URL carries no `code`/`error`.
   */
  complete(redirectedUrl: string): Promise<void>;
  /** Abandons the login: stops the server and rejects `result`. */
  cancel(): void;
}

export interface PkceLoginOptions {
  clientId: string;
  /** Preferred loopback port (the registered redirect URI's); any free port is used when it's taken. */
  port: number;
  fetch?: FetchLike;
  now?: () => number;
  /** Default 5 minutes. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

function page(title: string, text: string, status: number): Response {
  const html = `<!doctype html><meta charset="utf-8"><title>wv: ${title}</title><body style="font-family:sans-serif;margin:3em"><h1>${title}</h1><p>${text}</p></body>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

function bindLoopback(port: number, fetchHandler: (req: Request) => Promise<Response> | Response) {
  const serve = (p: number) => Bun.serve({ hostname: "127.0.0.1", port: p, fetch: fetchHandler });
  try {
    return serve(port);
  } catch (e) {
    const inUse = e instanceof Error && "code" in e && e.code === "EADDRINUSE";
    if (!inUse || port === 0) throw e;
    return serve(0);
  }
}

/** Starts the PKCE login: binds the loopback callback server and builds the authorization URL. */
export async function startPkceLogin(opts: PkceLoginOptions): Promise<PkceLogin> {
  const fetchFn = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const verifier = randomBase64url(64);
  const state = randomBase64url(16);

  const {
    promise: result,
    resolve: resolveResult,
    reject: rejectResult,
  } = Promise.withResolvers<SpotifyApiTokens>();
  // Callers may only await complete(); don't let an unobserved `result` rejection crash the process.
  result.catch(() => {});
  /** The single in-flight or finished attempt; later callbacks join it. */
  let attempt: Promise<void> | undefined;
  let settled = false;

  const server = bindLoopback(opts.port, async (req) => {
    const url = new URL(req.url);
    if (url.pathname !== "/callback") return new Response("Not found", { status: 404 });
    const handled = handle(url.searchParams);
    if (!handled)
      return page("Nothing to do", "This address waits for Spotify's login redirect.", 400);
    try {
      await handled;
      return page("Logged in", "wv is now connected to Spotify. You can close this tab.", 200);
    } catch (e) {
      const text = errorText(e).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
      return page("Login failed", `${text} You can close this tab.`, 400);
    }
  });
  const redirectUri = `http://127.0.0.1:${server.port}/callback`;

  const timer = setTimeout(
    () => fail(new ProviderError("spotify-api", "auth", "Spotify login timed out")),
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );

  function finish(): void {
    settled = true;
    clearTimeout(timer);
    // Graceful: the response to the request that finished the login still goes out.
    server.stop();
  }

  function fail(e: unknown): void {
    if (settled) return;
    finish();
    rejectResult(e);
  }

  /** Runs the redirect's outcome, or returns undefined when the query has neither `code` nor `error`. */
  function handle(params: URLSearchParams): Promise<void> | undefined {
    const code = params.get("code");
    const error = params.get("error");
    if (!code && !error) return undefined;
    if (attempt) return attempt;
    if (settled) return result.then(() => {});
    attempt = (async () => {
      if (params.get("state") !== state) {
        throw new ProviderError(
          "spotify-api",
          "auth",
          "Spotify login failed: the redirect's state doesn't match this login (stale or foreign URL)",
        );
      }
      if (error === "access_denied") {
        throw new ProviderError("spotify-api", "auth", "Spotify login was denied in the browser");
      }
      if (error) throw new ProviderError("spotify-api", "auth", `Spotify login failed: ${error}`);
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: redirectUri,
        client_id: opts.clientId,
        code_verifier: verifier,
      });
      const tok = await postToken(fetchFn, form, now());
      if (!tok.refresh_token) {
        throw new ProviderError(
          "spotify-api",
          "parse",
          "Spotify token response lacks a refresh token",
        );
      }
      const t = now();
      return {
        clientId: opts.clientId,
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token,
        expiresAt: t + tok.expires_in * 1000,
        issuedAt: t,
        scope: tok.scope ?? SPOTIFY_SCOPES.join(" "),
      };
    })().then(
      (tokens) => {
        if (settled) return;
        finish();
        resolveResult(tokens);
      },
      (e: unknown) => {
        fail(e);
        throw e;
      },
    );
    return attempt;
  }

  const authorize = new URL(AUTHORIZE_URL);
  authorize.search = new URLSearchParams({
    client_id: opts.clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    scope: SPOTIFY_SCOPES.join(" "),
    code_challenge_method: "S256",
    code_challenge: pkceChallenge(verifier),
  }).toString();

  return {
    url: authorize.toString(),
    redirectUri,
    result,
    complete(redirectedUrl) {
      let params: URLSearchParams;
      try {
        params = new URL(redirectedUrl.trim()).searchParams;
      } catch {
        return Promise.reject(
          new Error("not a URL; paste the full address from the browser's address bar"),
        );
      }
      return (
        handle(params) ??
        Promise.reject(
          new Error(
            "the URL has no `code` or `error` parameter; paste the final redirected address",
          ),
        )
      );
    },
    cancel() {
      fail(new ProviderError("spotify-api", "auth", "Spotify login cancelled"));
    },
  };
}
