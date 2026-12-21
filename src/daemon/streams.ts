import type { Database } from "bun:sqlite";
import type { Config } from "../core/config/schema.ts";
import type { Logger } from "../core/log.ts";
import { kvGet, kvSet } from "../db/repo/kv.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import { detectTool, type ToolEnv } from "../tools/binaries.ts";
import { type Cookie, withCookieFile } from "../tools/cookies.ts";
import { type JsRuntime, resolveJsRuntime } from "../tools/jsruntime.ts";
import {
  ensureTool,
  type ManagedDeps,
  ManagedToolError,
  readManifest,
  updateTool,
} from "../tools/managed.ts";
import {
  type ResolvedStream,
  resolveStream,
  STREAM_FORMAT,
  type YtdlpBinary,
  YtdlpError,
} from "../tools/ytdlp.ts";

/**
 * yt-dlp for the daemon (PLAN §9): finds yt-dlp and a Deno-free JS runtime once (installing the managed quickjs-ng
 * on first need), resolves stream URLs (with the YouTube Music login's cookies when there is one), and keeps managed
 * tools current with a weekly self-update.
 */

const UPDATE_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
/** Never wait longer than this for a URL to become available (yt-dlp's default playback wait is ~6 s). */
const MAX_AVAILABILITY_WAIT_MS = 15_000;
const UPDATE_KV = "tools.updated_at";

export interface StreamSource {
  /** Stream for a YouTube video id. */
  resolve(videoId: string): Promise<ResolvedStream>;
  /** The format selector streams are cached under. */
  readonly format: string;
}

export interface StreamServiceOptions {
  db: Database;
  log: Logger;
  ytdlp: Config["ytdlp"];
  toolEnv: ToolEnv;
  managed: ManagedDeps;
  selfPath: string;
  /** Persistent yt-dlp cache (player JS and challenge solutions). */
  cacheDir?: string;
  /** tmpfs dir (`$XDG_RUNTIME_DIR/wv`) for the cookie jar that exists only while a yt-dlp resolve runs (PLAN §6.6). */
  runtimeDir: string;
  /** YouTube rotated session cookies during a resolve; the owner stores the new set (the old one stops working). */
  onCookiesRotated?: (cookies: Cookie[]) => void;
  now?: () => number;
  /** Injected for tests. */
  run?: typeof resolveStream;
  sleep?: (ms: number) => Promise<void>;
}

export class StreamService implements StreamSource {
  readonly format = STREAM_FORMAT;
  readonly #o: StreamServiceOptions;
  #binary: Promise<YtdlpBinary> | null = null;
  #warnedSelf = false;
  #cookies: Cookie[] | null = null;

  constructor(opts: StreamServiceOptions) {
    this.#o = opts;
  }

  /** youtube.com cookies every following resolve passes to yt-dlp; null resolves anonymously. */
  setCookies(cookies: Cookie[] | null): void {
    this.#cookies = cookies && cookies.length > 0 ? cookies : null;
  }

  /** The yt-dlp binary and JS runtime resolves use (detected once), for other yt-dlp jobs such as cookie import. */
  binary(): Promise<YtdlpBinary> {
    return this.#binaryOnce();
  }

  async #detect(): Promise<YtdlpBinary> {
    const { toolEnv, ytdlp, log } = this.#o;
    const [bin, node, qjs] = await Promise.all([
      detectTool("yt-dlp", toolEnv),
      detectTool("node", toolEnv),
      detectTool("qjs", toolEnv),
    ]);
    if (!bin.path || bin.error) {
      throw new RpcError(
        RpcCode.DEPENDENCY_MISSING,
        bin.path
          ? `yt-dlp doesn't run: ${bin.error}`
          : "yt-dlp not found; needed to stream YouTube Music",
        { name: "yt-dlp", hint: "wv doctor --fix" },
      );
    }
    let runtime: JsRuntime = resolveJsRuntime({
      configured: ytdlp.js_runtime,
      allowSelfBun: ytdlp.allow_self_bun,
      node,
      qjs,
      selfPath: this.#o.selfPath,
    });
    // Without Node ≥ 22 the chain falls through to quickjs-ng, which wv installs on first need (PLAN §9.2).
    if (runtime.kind === "none" || (runtime.kind === "bun" && runtime.via === "self")) {
      try {
        const path = await ensureTool("qjs", this.#o.managed);
        runtime = { kind: "quickjs", path, via: "quickjs" };
        log.info("using managed quickjs-ng for yt-dlp", { path });
      } catch (e) {
        if (runtime.kind === "none") {
          log.warn("no JS runtime for yt-dlp; YouTube formats will be degraded", {
            error: e instanceof ManagedToolError ? e.message : String(e),
          });
        }
      }
    }
    if (runtime.kind === "bun" && !this.#warnedSelf) {
      this.#warnedSelf = true;
      log.warn("yt-dlp uses wv's own Bun (ytdlp.allow_self_bun); yt-dlp doesn't support it");
    }
    log.info("yt-dlp ready", {
      bin: bin.path,
      version: bin.version,
      runtime: runtime.kind === "none" ? "none" : `${runtime.kind}:${runtime.path}`,
    });
    return { bin: bin.path, runtime };
  }

  #binaryOnce(): Promise<YtdlpBinary> {
    this.#binary ??= this.#detect().catch((e: unknown) => {
      this.#binary = null;
      throw e;
    });
    return this.#binary;
  }

  /** Resolves once the URL is usable: YouTube rejects it until its `availableAt`. */
  async resolve(videoId: string): Promise<ResolvedStream> {
    const binary = await this.#binaryOnce();
    const run = this.#o.run ?? resolveStream;
    const cookies = this.#cookies;
    const resolveWith = (cookiesFile?: string) =>
      run({
        ...binary,
        videoId,
        format: this.format,
        now: this.#o.now,
        ...(this.#o.cacheDir ? { cacheDir: this.#o.cacheDir } : {}),
        ...(cookiesFile ? { cookiesFile } : {}),
      });
    let stream: ResolvedStream;
    try {
      stream = cookies
        ? await withCookieFile(this.#o.runtimeDir, cookies, resolveWith, (rotated) => {
            // Only adopt them if the login didn't change meanwhile.
            if (this.#cookies !== cookies) return;
            this.#cookies = rotated;
            this.#o.onCookiesRotated?.(rotated);
          })
        : await resolveWith();
    } catch (e) {
      if (e instanceof YtdlpError && e.kind === "spawn") this.#binary = null;
      throw e;
    }
    const wait = stream.availableAt - (this.#o.now ?? Date.now)();
    if (wait > 0) await (this.#o.sleep ?? Bun.sleep)(Math.min(wait, MAX_AVAILABILITY_WAIT_MS));
    return stream;
  }

  /** Self-update managed tools once a week (PLAN §9.3). System copies belong to the package manager. */
  async maybeUpdate(): Promise<void> {
    const { db, log, managed } = this.#o;
    const now = (this.#o.now ?? Date.now)();
    const last = Number(kvGet(db, UPDATE_KV) ?? 0);
    if (now - last < UPDATE_EVERY_MS) return;
    kvSet(db, UPDATE_KV, String(now));
    for (const entry of readManifest(managed.binDir)) {
      try {
        const r = await updateTool(entry.name, { ...managed, channel: this.#o.ytdlp.channel });
        if (r.changed) {
          log.info("managed tool updated", { name: entry.name, from: r.from, to: r.to });
          this.#binary = null;
        }
      } catch (e) {
        log.warn("managed tool update failed", { name: entry.name, error: String(e) });
      }
    }
  }
}
