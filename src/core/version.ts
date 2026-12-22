import pkg from "../../package.json" with { type: "json" };

export const VERSION: string = pkg.version;
/** IPC protocol version (PLAN §11). Bump on any incompatible change to methods, params or notifications. */
export const PROTOCOL = 10;
