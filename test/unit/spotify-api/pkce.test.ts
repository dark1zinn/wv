import { afterEach, describe, expect, test } from "bun:test";
import { ProviderError } from "../../../src/providers/errors.ts";
import {
  type PkceLogin,
  type PkceLoginOptions,
  pkceChallenge,
  refreshExpiry,
  SPOTIFY_SCOPES,
  startPkceLogin,
} from "../../../src/providers/spotify-api/pkce.ts";
import { fakeFetch, json, T0 } from "./helpers.ts";

const DAY = 86_400_000;
const logins: PkceLogin[] = [];

afterEach(() => {
  for (const l of logins.splice(0)) l.cancel();
});

function tokenEndpoint() {
  return fakeFetch({
    token: () =>
      json({
        access_token: "access-new",
        token_type: "Bearer",
        expires_in: 3600,
        scope: "user-library-read",
        refresh_token: "refresh-new",
      }),
  });
}

async function login(opts: Partial<PkceLoginOptions> = {}) {
  const fetch = tokenEndpoint();
  const l = await startPkceLogin({ clientId: "cid", port: 0, fetch, now: () => T0, ...opts });
  logins.push(l);
  const params = new URL(l.url).searchParams;
  return { l, fetch, params, state: params.get("state") ?? "" };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  );
  if (!(e instanceof Error)) throw new Error("expected a rejection");
  return e;
}

async function refused(url: string): Promise<boolean> {
  return fetch(url).then(
    () => false,
    () => true,
  );
}

describe("pkceChallenge", () => {
  test("RFC 7636 appendix B vector", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("startPkceLogin", () => {
  test("loopback callback exchanges the code with the verifier behind the challenge", async () => {
    const { l, fetch, params, state } = await login();
    expect(l.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(params.get("client_id")).toBe("cid");
    expect(params.get("response_type")).toBe("code");
    expect(params.get("redirect_uri")).toBe(l.redirectUri);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("scope")).toBe(SPOTIFY_SCOPES.join(" "));
    expect(state.length).toBeGreaterThanOrEqual(16);

    const res = await globalThis.fetch(`${l.redirectUri}?code=the-code&state=${state}`);
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(page).toContain("close this tab");
    expect(page).not.toContain("access-new");
    expect(page).not.toContain("the-code");

    expect(await l.result).toEqual({
      clientId: "cid",
      accessToken: "access-new",
      refreshToken: "refresh-new",
      expiresAt: T0 + 3_600_000,
      issuedAt: T0,
      scope: "user-library-read",
    });
    expect(fetch.calls).toHaveLength(1);
    const form = fetch.calls[0]?.form;
    expect(fetch.calls[0]?.method).toBe("POST");
    expect(fetch.calls[0]?.headers.get("authorization")).toBeNull();
    expect(form?.get("grant_type")).toBe("authorization_code");
    expect(form?.get("code")).toBe("the-code");
    expect(form?.get("redirect_uri")).toBe(l.redirectUri);
    expect(form?.get("client_id")).toBe("cid");
    const verifier = form?.get("code_verifier") ?? "";
    expect(verifier).toMatch(/^[\w-]{43,128}$/);
    expect(pkceChallenge(verifier)).toBe(params.get("code_challenge") ?? "");
    expect(await refused(l.redirectUri)).toBe(true);
  });

  test("complete() accepts the pasted redirected URL", async () => {
    const { l, fetch, state } = await login();
    await l.complete(`  ${l.redirectUri}?code=pasted&state=${state}\n`);
    expect((await l.result).accessToken).toBe("access-new");
    expect(fetch.calls[0]?.form?.get("code")).toBe("pasted");
    expect(await refused(l.redirectUri)).toBe(true);
  });

  test("complete() with a URL lacking code/error leaves the login running", async () => {
    const { l, state } = await login();
    expect((await rejection(l.complete("not a url"))).message).toContain("not a URL");
    expect((await rejection(l.complete(l.redirectUri))).message).toContain("code");
    await l.complete(`${l.redirectUri}?code=c&state=${state}`);
    expect((await l.result).refreshToken).toBe("refresh-new");
  });

  test("state mismatch rejects without exchanging the code", async () => {
    const { l, fetch } = await login();
    const err = await rejection(l.complete(`${l.redirectUri}?code=c&state=forged`));
    expect(err.message).toContain("state");
    expect(await rejection(l.result)).toBe(err);
    expect(fetch.calls).toHaveLength(0);
    expect(await refused(l.redirectUri)).toBe(true);
  });

  test("access_denied on the loopback rejects with a denial", async () => {
    const { l, fetch, state } = await login();
    const res = await globalThis.fetch(`${l.redirectUri}?error=access_denied&state=${state}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("denied");
    const err = await rejection(l.result);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toContain("denied");
    expect(fetch.calls).toHaveLength(0);
  });

  test("other paths and empty callbacks don't end the login", async () => {
    const { l, state } = await login();
    expect(
      (await globalThis.fetch(l.redirectUri.replace("/callback", "/favicon.ico"))).status,
    ).toBe(404);
    expect((await globalThis.fetch(l.redirectUri)).status).toBe(400);
    await l.complete(`${l.redirectUri}?code=c&state=${state}`);
    await l.result;
  });

  test("falls back to a free port when the requested one is taken", async () => {
    const blocker = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("busy"),
    });
    try {
      const { l, params } = await login({ port: blocker.port });
      const port = Number(new URL(l.redirectUri).port);
      expect(port).not.toBe(blocker.port);
      expect(port).toBeGreaterThan(0);
      expect(params.get("redirect_uri")).toBe(l.redirectUri);
    } finally {
      blocker.stop(true);
    }
  });

  test("times out", async () => {
    const { l } = await login({ timeoutMs: 20 });
    expect((await rejection(l.result)).message).toContain("timed out");
    expect(await refused(l.redirectUri)).toBe(true);
  });

  test("cancel rejects and stops the server", async () => {
    const { l } = await login();
    l.cancel();
    expect((await rejection(l.result)).message).toContain("cancelled");
    expect(await refused(l.redirectUri)).toBe(true);
  });

  test("token endpoint errors reject the login", async () => {
    const fetch = fakeFetch({
      token: () =>
        json({ error: "invalid_grant", error_description: "Invalid authorization code" }, 400),
    });
    const { l, state } = await login({ fetch });
    const err = await rejection(l.complete(`${l.redirectUri}?code=c&state=${state}`));
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).kind).toBe("auth");
    expect(err.message).toContain("invalid_grant");
    expect(await rejection(l.result)).toBe(err);
  });
});

describe("refreshExpiry", () => {
  test("expires 180 days after the authorization, warns from day 165", () => {
    const issuedAt = T0;
    expect(refreshExpiry({ issuedAt }, T0).expiresAt).toBe(T0 + 180 * DAY);
    expect(refreshExpiry({ issuedAt }, T0 + 165 * DAY - 1).warn).toBe(false);
    expect(refreshExpiry({ issuedAt }, T0 + 165 * DAY).warn).toBe(true);
    expect(refreshExpiry({ issuedAt }, T0 + 200 * DAY).warn).toBe(true);
  });
});
