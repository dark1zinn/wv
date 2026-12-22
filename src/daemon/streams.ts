import type { Database } from "bun:sqlite";
import * as v from "valibot";
import type { Config } from "../core/config/schema.ts";
import type { Logger } from "../core/log.ts";
import { kvDelete, kvGet, kvSet } from "../db/repo/kv.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import { DirectStreamError, DirectStreams } from "../providers/ytmusic/stream.ts";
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
import { type Network, offlineError } from "./network.ts";
import type { YoutubeHealth } from "./youtube-health.ts";

/**
 * YouTube streams for the daemon (PLAN §9). Most come straight from YouTube (providers/ytmusic/stream.ts), which takes
 * a second or two. yt-dlp is the dependable way behind it: when the direct one fails, and always for accounts with
 * YouTube Premium, whose better formats need the login. For that this finds yt-dlp and a Deno-free JS runtime once
 * (installing the managed quickjs-ng on first need) and keeps managed tools current with a weekly self-update.
 */

const UPDATE_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
/** Never wait longer than this for a URL to become available (yt-dlp's default playback wait is ~6 s). */
const MAX_AVAILABILITY_WAIT_MS = 15_000;
const UPDATE_KV = "tools.updated_at";
const VISITOR_KV = "ytmusic.visitor";
const PREMIUM_KV = "ytmusic.premium";
/** While tracks play directly, yt-dlp looks this often whether the login's account has Premium (by now). */
const ACCOUNT_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
/** That is a whole yt-dlp run: it waits until the track that caused it plays. */
const ACCOUNT_CHECK_DELAY_MS = 20_000;
/** After YouTube's bot check, or this many failures in a row, streams come from yt-dlp only for a while. */
const DIRECT_PAUSE_MS = 60 * 60 * 1000;
const DIRECT_MAX_FAILURES = 3;

const PremiumSchema = v.object({ premium: v.boolean(), at: v.number() });

export interface StreamSource {
  /** Stream for a YouTube video id. `thorough`: always through yt-dlp, no shortcut. */
  resolve(videoId: string, opts?: { thorough?: boolean }): Promise<ResolvedStream>;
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
  /** YouTube signed the login out (told once per login). */
  onSignedOut?: () => void;
  /** A direct stream that fails for lack of internet neither counts against the shortcut nor waits for yt-dlp. */
  network?: Network | null;
  /** Told which videos load and which YouTube or yt-dlp breaks on. */
  health?: Pick<YoutubeHealth, "success" | "failure">;
  now?: () => number;
  /** Injected for tests. */
  run?: typeof resolveStream;
  /** The shortcut; null to always use yt-dlp. Default: `DirectStreams`. */
  direct?: Pick<DirectStreams, "resolve"> | null;
  sleep?: (ms: number) => Promise<void>;
  accountCheckDelayMs?: number;
}

export class StreamService implements StreamSource {
  readonly format = STREAM_FORMAT;
  readonly #o: StreamServiceOptions;
  #binary: Promise<YtdlpBinary> | null = null;
  #warnedSelf = false;
  #cookies: Cookie[] | null = null;
  readonly #direct: Pick<DirectStreams, "resolve"> | null;
  #directFailures = 0;
  #directPausedUntil = 0;
  #directPausedAt = 0;
  #accountCheck: Timer | undefined;
  /** The login already reported as signed out. */
  #deadLogin: Cookie[] | null = null;

  constructor(opts: StreamServiceOptions) {
    this.#o = opts;
    const { db } = opts;
    this.#direct =
      opts.direct !== undefined
        ? opts.direct
        : new DirectStreams({
            visitor: {
              get: () => kvGet(db, VISITOR_KV),
              set: (id) => (id === null ? kvDelete(db, VISITOR_KV) : kvSet(db, VISITOR_KV, id)),
            },
          });
    opts.network?.onChange((online, since) => {
      if (!online) return;
      // Failures during the outage were its doing.
      this.#directFailures = 0;
      if (this.#directPausedAt >= since) this.#directPausedUntil = 0;
    });
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  /** youtube.com cookies every following resolve passes to yt-dlp; null resolves anonymously. */
  setCookies(cookies: Cookie[] | null): void {
    const next = cookies && cookies.length > 0 ? cookies : null;
    // Another login may be another account, or the same one after it had expired and looked like one without Premium.
    // The stored login at start-up is neither.
    if (this.#cookies || !next) {
      kvDelete(this.#o.db, PREMIUM_KV);
      this.close();
    }
    this.#cookies = next;
  }

  /** Stop pending background work (daemon shutdown). */
  close(): void {
    clearTimeout(this.#accountCheck);
    this.#accountCheck = undefined;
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

  /** Resolves once the URL is usable. */
  async resolve(videoId: string, opts: { thorough?: boolean } = {}): Promise<ResolvedStream> {
    const account = this.#cookies ? this.#account() : null;
    if (!opts.thorough && !account?.premium) {
      const stream = await this.#tryDirect(videoId);
      if (stream) {
        // Not known yet: this track plays in normal quality while yt-dlp finds out.
        if (this.#cookies && !(account && this.#now() - account.at < ACCOUNT_CHECK_EVERY_MS))
          this.#checkAccountLater(videoId);
        this.#o.health?.success();
        return stream;
      }
    }
    try {
      const stream = await this.#ytdlp(videoId);
      this.#o.health?.success();
      return stream;
    } catch (e) {
      const broken = e instanceof YtdlpError && (e.kind === "extractor" || e.kind === "format");
      // yt-dlp reports a lost connection as a failed extraction too.
      if (
        broken &&
        (await this.#o.network?.suspect(e)) !== false &&
        this.#o.health?.failure(videoId, e)
      )
        throw new YtdlpError("broken", e.message);
      throw e;
    }
  }

  async #tryDirect(videoId: string): Promise<ResolvedStream | null> {
    if (!this.#direct || this.#now() < this.#directPausedUntil) return null;
    try {
      const stream = await this.#direct.resolve(videoId);
      this.#directFailures = 0;
      return stream;
    } catch (e) {
      const kind = e instanceof DirectStreamError ? e.kind : "broken";
      if (kind === "broken" && this.#o.network && !(await this.#o.network.suspect(e)))
        throw offlineError();
      this.#o.log.debug("no direct stream; asking yt-dlp", { video: videoId, kind, error: e });
      if (kind === "video") return null;
      if (kind === "bot-check" || ++this.#directFailures >= DIRECT_MAX_FAILURES) {
        this.#directFailures = 0;
        this.#directPausedAt = this.#now();
        this.#directPausedUntil = this.#directPausedAt + DIRECT_PAUSE_MS;
        this.#o.log.warn("direct YouTube streams don't work now; tracks start slower via yt-dlp", {
          minutes: DIRECT_PAUSE_MS / 60_000,
          error: e,
        });
      }
      return null;
    }
  }

  /** What yt-dlp last saw of the login's account; null before the first time. */
  #account(): v.InferOutput<typeof PremiumSchema> | null {
    const raw = kvGet(this.#o.db, PREMIUM_KV);
    const r = v.safeParse(v.pipe(v.string(), v.parseJson(), PremiumSchema), raw);
    return r.success ? r.output : null;
  }

  #checkAccountLater(videoId: string): void {
    if (this.#accountCheck) return;
    this.#accountCheck = setTimeout(() => {
      void this.#ytdlp(videoId)
        .catch((e: unknown) => this.#o.log.debug("YouTube account check failed", { error: e }))
        .finally(() => {
          this.#accountCheck = undefined;
        });
    }, this.#o.accountCheckDelayMs ?? ACCOUNT_CHECK_DELAY_MS);
    this.#accountCheck.unref();
  }

  /** What a logged-in yt-dlp run says about the login. */
  #learn(cookies: Cookie[], account: ResolvedStream["account"], rotated: Cookie[] | null): void {
    if (account === "signed-out") {
      // Says nothing about Premium, and what's left of the cookies is no login any more.
      if (this.#deadLogin === cookies) return;
      this.#deadLogin = cookies;
      this.#o.onSignedOut?.();
      return;
    }
    if (rotated) {
      this.#cookies = rotated;
      this.#o.onCookiesRotated?.(rotated);
    }
    const premium = account === "premium";
    kvSet(this.#o.db, PREMIUM_KV, JSON.stringify({ premium, at: this.#now() }));
  }

  /** Waits for the URL's `availableAt`: YouTube rejects it before. */
  async #ytdlp(videoId: string): Promise<ResolvedStream> {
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
    let rotated: Cookie[] | null = null;
    try {
      stream = cookies
        ? await withCookieFile(this.#o.runtimeDir, cookies, resolveWith, (c) => {
            rotated = c;
          })
        : await resolveWith();
      // Unless the login changed meanwhile.
      if (cookies && this.#cookies === cookies) this.#learn(cookies, stream.account, rotated);
    } catch (e) {
      if (e instanceof YtdlpError && e.kind === "spawn") this.#binary = null;
      throw e;
    }
    const wait = stream.availableAt - this.#now();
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
