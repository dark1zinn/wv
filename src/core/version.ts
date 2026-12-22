import pkg from "../../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
/** IPC protocol version (PLAN §11). Bump on any incompatible change to methods, params or notifications. */
export const PROTOCOL = 11;

/** Whether release `a` came after `b`; false when either isn't a version. */
export function isNewer(a: string, b: string): boolean {
  return Bun.semver.satisfies(a, `>${b}`);
}

/** What to tell the user when the running daemon is from an older release than this program; null when it isn't. */
export function outdatedDaemon(daemonVersion: string): string | null {
  return isNewer(VERSION, daemonVersion)
    ? `the daemon still runs wv ${daemonVersion}; it changes to ${VERSION} once the music is paused, or now with: wv daemon restart`
    : null;
}
