import { compareVersions, type ToolInfo } from "./binaries.ts";

/**
 * JS runtime yt-dlp uses for YouTube's signature/"n" challenges (PLAN §9.2). Deno is never used:
 * `--no-js-runtimes` always comes first, then at most one `--js-runtimes` from this chain.
 */

export type JsRuntimeKind = "node" | "quickjs" | "bun";

export type JsRuntime =
  | {
      kind: JsRuntimeKind;
      path: string;
      via: "config" | "node" | "quickjs" | "self";
      version?: string;
    }
  | { kind: "none" };

export const MIN_NODE = "22";

export interface JsRuntimeInputs {
  /** `ytdlp.js_runtime` from config: "" or "<kind>:<path>". */
  configured: string;
  allowSelfBun: boolean;
  node: ToolInfo;
  /** The wv-managed quickjs-ng (`<data>/bin/qjs`). PATH copies are not trusted to be quickjs-ng. */
  qjs: ToolInfo;
  /** Path of the running wv executable, used for the opt-in `self` runtime. */
  selfPath: string;
}

export function resolveJsRuntime(i: JsRuntimeInputs): JsRuntime {
  if (i.configured) {
    const sep = i.configured.indexOf(":");
    // The config schema only admits node:/quickjs:/bun: prefixes.
    const kind = i.configured.slice(0, sep) as JsRuntimeKind;
    return { kind, path: i.configured.slice(sep + 1), via: "config" };
  }
  if (i.node.path && i.node.version && compareVersions(i.node.version, MIN_NODE) >= 0) {
    return { kind: "node", path: i.node.path, via: "node", version: i.node.version };
  }
  if (i.qjs.managed && i.qjs.path) {
    return {
      kind: "quickjs",
      path: i.qjs.path,
      via: "quickjs",
      ...(i.qjs.version ? { version: i.qjs.version } : {}),
    };
  }
  if (i.allowSelfBun) return { kind: "bun", path: i.selfPath, via: "self" };
  return { kind: "none" };
}

/** yt-dlp arguments selecting the runtime. */
export function ytdlpRuntimeArgs(rt: JsRuntime): string[] {
  return rt.kind === "none"
    ? ["--no-js-runtimes"]
    : ["--no-js-runtimes", "--js-runtimes", `${rt.kind}:${rt.path}`];
}

/** Extra environment for the yt-dlp process: the wv binary only acts as a plain Bun runtime with BUN_BE_BUN=1. */
export function ytdlpRuntimeEnv(rt: JsRuntime): Record<string, string> {
  return rt.kind !== "none" && rt.via === "self" ? { BUN_BE_BUN: "1" } : {};
}
