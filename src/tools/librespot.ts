import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../core/paths.ts";
import { compareVersions, detectTool, type ToolEnv } from "./binaries.ts";

/**
 * The system librespot (PLAN §6.4), shared by the daemon engine, `wv login spotify --librespot` and doctor.
 * wv never downloads it; the user installs it.
 */

/** 0.8 speaks Spotify's current backends and logs in with OAuth only. */
export const MIN_LIBRESPOT = "0.8.0";

/** Hidden `wv` command librespot runs on player events (src/bin/wv.ts); its argument is the daemon socket. */
export const LIBRESPOT_HOOK = "__librespot-event";

export interface LibrespotBinary {
  path: string;
  version: string;
}

/** The librespot on PATH and its version; null when there's none or it doesn't run. */
export async function findLibrespot(env: ToolEnv): Promise<LibrespotBinary | null> {
  const t = await detectTool("librespot", env);
  return t.path && t.version ? { path: t.path, version: t.version } : null;
}

export function librespotTooOld(version: string): boolean {
  return compareVersions(version, MIN_LIBRESPOT) < 0;
}

/**
 * `systemCacheDir` holds librespot's reusable credentials (kept with wv's other secrets, 0700); `cacheDir` its
 * audio cache.
 */
export function librespotDirs(paths: Paths): { systemCacheDir: string; cacheDir: string } {
  return {
    systemCacheDir: join(paths.dataDir, "librespot"),
    cacheDir: join(paths.cacheDir, "librespot"),
  };
}

/** librespot's cached login: `{"username", "auth_type", "auth_data"}` (core/src/cache.rs). */
export function credentialsFile(systemCacheDir: string): string {
  return join(systemCacheDir, "credentials.json");
}

/** The account librespot logged in as, "" when it didn't say; null when it has no usable credentials. */
export function librespotUser(systemCacheDir: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(credentialsFile(systemCacheDir), "utf8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const { username, auth_data } = raw as { username?: unknown; auth_data?: unknown };
  if (typeof auth_data !== "string" || auth_data === "") return null;
  return typeof username === "string" ? username : "";
}

export function librespotLoggedIn(systemCacheDir: string): boolean {
  return librespotUser(systemCacheDir) !== null;
}

export const LIBRESPOT_LOGIN_HINT = "run wv login spotify --librespot";

/** A line saying librespot's session is up (core/src/session.rs). */
export const AUTHENTICATED = /Authenticated as '(.*)' !/;

/** env_logger's `[time LEVEL target] message` → message. */
export function logMessage(line: string): string {
  return line.replace(/^\[[^\]]*\]\s*/, "");
}

/** Why librespot exited, from what it printed (main.rs, core/src/session.rs, core/src/connection/mod.rs). */
export function librespotExit(
  lines: string[],
  code: number | null,
): { reason: "premium" | "auth" | "unavailable"; message: string } {
  const text = lines.join("\n");
  if (/does not support .* accounts|Premium account required/.test(text)) {
    return { reason: "premium", message: "librespot needs Spotify Premium" };
  }
  if (/Bad credentials|Could not validate credentials|Credentials are required/.test(text)) {
    return {
      reason: "auth",
      message: `librespot's Spotify login isn't valid; ${LIBRESPOT_LOGIN_HINT}`,
    };
  }
  const last = lines.findLast((l) => / ERROR /.test(l) || l.includes("panicked")) ?? lines.at(-1);
  return {
    reason: "unavailable",
    message: `librespot exited (${code ?? "signal"})${last ? `: ${logMessage(last)}` : ""}`,
  };
}
