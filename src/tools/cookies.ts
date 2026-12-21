import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AccountProviderId } from "../providers/types.ts";

/**
 * Browser cookies as wv stores and hands them around (PLAN §6.6): captured by the browser/import/paste logins, kept in
 * the keyring as JSON, written as a Netscape jar only while a yt-dlp process needs them.
 */

export interface Cookie {
  name: string;
  value: string;
  /** As the browser stores it: a leading dot (`.youtube.com`) means the cookie also applies to subdomains. */
  domain: string;
  path: string;
  /** Epoch seconds; 0 = session cookie. */
  expires: number;
  secure: boolean;
  httpOnly: boolean;
}

/** What a cookie-based login has to capture for a provider. */
export interface CookieTarget {
  /** Registrable domains whose cookies are kept. */
  domains: string[];
  /** Cookie names that must all be present for the login to count. */
  required: string[];
  /** When set, only these names are kept; otherwise every cookie on `domains`. */
  keep?: string[];
  /** Page the browser login opens. */
  loginUrl: string;
  /** Page yt-dlp is pointed at when importing from a browser profile. */
  siteUrl: string;
}

export const COOKIE_TARGETS: Record<Exclude<AccountProviderId, "spotify-api">, CookieTarget> = {
  "spotify-web": {
    domains: ["spotify.com"],
    required: ["sp_dc"],
    keep: ["sp_dc", "sp_key"],
    loginUrl: "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F",
    siteUrl: "https://open.spotify.com/",
  },
  ytmusic: {
    domains: ["youtube.com"],
    // InnerTube signs requests with SAPISIDHASH; SID/HSID/SSID carry the Google session.
    required: ["SAPISID", "__Secure-3PAPISID", "SID", "HSID", "SSID"],
    loginUrl:
      "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F",
    siteUrl: "https://music.youtube.com/",
  },
};

/** Whether a cookie stored for `cookieDomain` is sent to `host` (RFC 6265 §5.1.3 domain-match). */
export function domainMatches(cookieDomain: string, host: string): boolean {
  const d = cookieDomain.toLowerCase().replace(/^\./, "");
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/** The cookies a login target keeps: on its domains, unexpired, and (when it says) only the named ones. */
export function selectCookies(
  cookies: Cookie[],
  target: CookieTarget,
  nowMs = Date.now(),
): Cookie[] {
  const now = nowMs / 1000;
  return cookies.filter(
    (c) =>
      target.domains.some(
        (d) => domainMatches(c.domain, d) || domainMatches(d, c.domain.replace(/^\./, "")),
      ) &&
      (c.expires === 0 || c.expires > now) &&
      (!target.keep || target.keep.includes(c.name)),
  );
}

/** The required names a cookie set is missing (empty = the login is complete). */
export function missingCookies(cookies: Cookie[], target: CookieTarget): string[] {
  const have = new Set(cookies.map((c) => c.name));
  return target.required.filter((n) => !have.has(n));
}

/** `Cookie:` header value for a request to `url`. */
export function cookieHeader(cookies: Cookie[], url: string | URL, nowMs = Date.now()): string {
  const u = typeof url === "string" ? new URL(url) : url;
  const now = nowMs / 1000;
  const path = u.pathname || "/";
  return cookies
    .filter(
      (c) =>
        domainMatches(c.domain, u.hostname) &&
        (path === c.path ||
          path.startsWith(c.path.endsWith("/") ? c.path : `${c.path}/`) ||
          c.path === "/") &&
        (!c.secure || u.protocol === "https:") &&
        (c.expires === 0 || c.expires > now),
    )
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/** Cookies from a `Cookie:` header or a bare `name=value; …` string (the paste login). */
export function parseCookieHeader(text: string, domain: string): Cookie[] {
  const body = text.trim().replace(/^cookie:\s*/i, "");
  const out: Cookie[] = [];
  for (const part of body.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || !value) continue;
    out.push({
      name,
      value,
      domain: `.${domain}`,
      path: "/",
      expires: 0,
      secure: true,
      httpOnly: false,
    });
  }
  return out;
}

const HTTP_ONLY_PREFIX = "#HttpOnly_";

/** Parse a Netscape/Mozilla cookie jar (what yt-dlp `--cookies` reads and writes). */
export function parseNetscapeJar(text: string): Cookie[] {
  const out: Cookie[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    let httpOnly = false;
    if (line.startsWith(HTTP_ONLY_PREFIX)) {
      httpOnly = true;
      line = line.slice(HTTP_ONLY_PREFIX.length);
    } else if (line.startsWith("#") || line.trim() === "") {
      continue;
    }
    const f = line.split("\t");
    if (f.length < 7) continue;
    const [domain, , path, secure, expires, name, ...rest] = f as [
      string,
      string,
      string,
      string,
      string,
      string,
      ...string[],
    ];
    out.push({
      name,
      value: rest.join("\t"),
      domain,
      path,
      expires: Number(expires) || 0,
      secure: secure.toUpperCase() === "TRUE",
      httpOnly,
    });
  }
  return out;
}

/** Serialize cookies as a Netscape jar. */
export function formatNetscapeJar(cookies: Cookie[]): string {
  const lines = [
    "# Netscape HTTP Cookie File",
    "# Written by wv; deleted when the process using it exits.",
    "",
  ];
  for (const c of cookies) {
    const sub = c.domain.startsWith(".") ? "TRUE" : "FALSE";
    const prefix = c.httpOnly ? HTTP_ONLY_PREFIX : "";
    lines.push(
      `${prefix}${c.domain}\t${sub}\t${c.path}\t${c.secure ? "TRUE" : "FALSE"}\t${Math.trunc(c.expires)}\t${c.name}\t${c.value}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

let jarSeq = 0;

const cookieKey = (c: Cookie) => `${c.domain}\t${c.path}\t${c.name}`;

/**
 * The cookie set after a tool rewrote the jar: the originals with any values the jar changed, plus cookies it added.
 * Null when nothing changed. Cookies the tool dropped are kept: a tool saving only what it saw mustn't log wv out.
 */
export function mergeRotatedCookies(original: Cookie[], jar: Cookie[]): Cookie[] | null {
  const byKey = new Map(original.map((c) => [cookieKey(c), c]));
  let changed = false;
  for (const c of jar) {
    const key = cookieKey(c);
    const old = byKey.get(key);
    if (old && old.value === c.value && old.expires === c.expires) continue;
    byKey.set(key, c);
    changed = true;
  }
  return changed ? [...byKey.values()] : null;
}

/**
 * Run `fn` with the cookies written to a 0600 Netscape jar in `dir` (the tmpfs runtime dir, PLAN §6.6), deleting the
 * file afterwards whatever happens. yt-dlp saves the cookies a site rotated back into the jar; `onRotated` gets the
 * updated set (see `mergeRotatedCookies`) so the caller can keep its copy valid.
 */
export async function withCookieFile<T>(
  dir: string,
  cookies: Cookie[],
  fn: (path: string) => Promise<T>,
  onRotated?: (cookies: Cookie[]) => void,
): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `cookies-${process.pid}-${++jarSeq}.txt`);
  await writeFile(path, formatNetscapeJar(cookies), { mode: 0o600, flag: "wx" });
  try {
    const result = await fn(path);
    if (onRotated) {
      const jar = parseNetscapeJar(
        await Bun.file(path)
          .text()
          .catch(() => ""),
      );
      const merged = mergeRotatedCookies(cookies, jar);
      if (merged) onRotated(merged);
    }
    return result;
  } finally {
    await rm(path, { force: true });
  }
}
