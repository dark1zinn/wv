import { chmod, mkdtemp, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import type { Logger } from "../core/log.ts";
import {
  browserLabel,
  detectBrowsers,
  type BrowserName,
  type InstalledBrowser,
  matchBrowser,
} from "./browsers.ts";
import { type Cookie, type CookieTarget, missingCookies, selectCookies } from "./cookies.ts";

/**
 * The `browser` login (PLAN §6.6): a visible app window with a throwaway profile, watched over the Chrome DevTools
 * Protocol until the site has set the target's cookies. The user types credentials into the real site; wv only reads
 * the resulting cookies, keeps the target's, and deletes the profile.
 */

export type LoginErrorCode =
  "no-browser" | "timeout" | "canceled" | "browser-exited" | "missing-cookies" | "import-failed";

/** Why a cookie login (browser window or profile import) produced no cookies. */
export class LoginError extends Error {
  constructor(
    readonly code: LoginErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LoginError";
  }
}

/** A launched browser. `kill` signals its whole process group. */
export interface BrowserProcess {
  pid: number;
  exited: Promise<unknown>;
  kill(signal: NodeJS.Signals): void;
  /** The last lines the browser wrote to stderr (after its last chunk was read), for explaining a failed start. */
  stderrTail?(): Promise<string>;
}

export type SpawnBrowser = (
  argv: string[],
  env: Record<string, string | undefined>,
) => BrowserProcess;

export interface BrowserLoginOptions {
  target: CookieTarget;
  /** Must be a chromium-family browser; default: `prefer` if it can do it, else the most recently used one that can. */
  browser?: BrowserName;
  /** The user's default browser (`defaultBrowserId`). */
  prefer?: string | null;
  /** Passed to the browser as is, so DISPLAY / WAYLAND_DISPLAY / DBUS_SESSION_BUS_ADDRESS reach it. */
  env: Record<string, string | undefined>;
  /** Default 5 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
  log: Logger;
  /** Parent of the throwaway profile dir; default the OS temp dir. */
  tmpRoot?: string;
  spawn?: SpawnBrowser;
  which?: (cmd: string) => string | null;
  exists?: (path: string) => boolean;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 500;
const PORT_FILE_POLL_MS = 100;
const CDP_CALL_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 3000;
const KILL_GRACE_MS = 2000;

/** Bytes of browser stderr kept for error messages. */
const STDERR_TAIL = 4096;
/** How long to wait for the stderr reader to drain after the browser exited. */
const STDERR_DRAIN_MS = 200;

const defaultSpawn: SpawnBrowser = (argv, env) => {
  const proc = Bun.spawn(argv, {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    // Own process group, so the renderer/GPU/zygote helpers die with it.
    detached: true,
  });
  let tail = "";
  const drained = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      tail = (tail + decoder.decode(chunk, { stream: true })).slice(-STDERR_TAIL);
    }
  })().catch(() => {});
  return {
    pid: proc.pid,
    exited: proc.exited,
    // `exited` can settle before the reader has consumed the last chunk, which usually holds the error.
    stderrTail: async () => {
      await Promise.race([drained, Bun.sleep(STDERR_DRAIN_MS)]);
      return tail;
    },
    kill: (signal) => {
      try {
        process.kill(-proc.pid, signal);
      } catch {
        proc.kill(signal);
      }
    },
  };
};

/** Launch flags: a throwaway profile, no first-run UI, and nothing that reaches the user's keyring. */
export function browserArgs(userDataDir: string, url: string): string[] {
  return [
    `--user-data-dir=${userDataDir}`,
    `--app=${url}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--password-store=basic",
    "--use-mock-keychain",
    "--disable-sync",
  ];
}

function pickBrowser(o: BrowserLoginOptions): InstalledBrowser & { executable: string } {
  const installed = detectBrowsers({
    env: o.env,
    home: o.env.HOME || homedir(),
    ...(o.which ? { which: o.which } : {}),
    ...(o.exists ? { exists: o.exists } : {}),
  });
  if (installed.some((b) => b.name === o.browser && b.family !== "chromium"))
    throw new LoginError(
      "no-browser",
      `${browserLabel(o.browser!)} can't be driven for a login window; use a Chromium-based browser or --method import`,
    );
  const found = installed.filter(
    (b): b is InstalledBrowser & { executable: string } =>
      b.family === "chromium" && b.executable !== null && (!o.browser || b.name === o.browser),
  );
  const usual = o.prefer
    ? matchBrowser(
        o.prefer,
        found.map((b) => b.name),
      )
    : null;
  const pick = found.find((b) => b.name === usual) ?? found[0];
  if (!pick)
    throw new LoginError(
      "no-browser",
      o.browser
        ? `${browserLabel(o.browser)} isn't installed (not found on PATH)`
        : "no Chromium-based browser found (Chrome, Chromium, Brave, …); use --method import or paste",
    );
  return pick;
}

const CdpCookie = v.object({
  name: v.string(),
  value: v.string(),
  domain: v.string(),
  path: v.string(),
  expires: v.number(),
  httpOnly: v.boolean(),
  secure: v.boolean(),
  session: v.optional(v.boolean()),
});
const GetCookiesResult = v.object({ cookies: v.array(CdpCookie) });

/** Cookies from a CDP `Storage.getCookies` result (`expires` is -1 or fractional seconds for session/persistent). */
export function parseCdpCookies(result: unknown): Cookie[] {
  const parsed = v.safeParse(GetCookiesResult, result);
  if (!parsed.success) throw new Error("unexpected Storage.getCookies reply");
  return parsed.output.cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expires: c.session || c.expires <= 0 ? 0 : Math.floor(c.expires),
    secure: c.secure,
    httpOnly: c.httpOnly,
  }));
}

const CdpMessage = v.object({
  id: v.optional(v.number()),
  result: v.optional(v.unknown()),
  error: v.optional(v.object({ message: v.string() })),
});

/** Minimal CDP client on the browser target: request/response only, events ignored. */
class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (r: unknown) => void; reject: (e: Error) => void }
  >();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (ev) => {
      let msg: v.InferOutput<typeof CdpMessage>;
      try {
        const parsed = v.safeParse(CdpMessage, JSON.parse(String(ev.data)));
        if (!parsed.success) return;
        msg = parsed.output;
      } catch {
        return;
      }
      if (msg.id === undefined) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`CDP: ${msg.error.message}`));
      else p.resolve(msg.result);
    };
    ws.onclose = () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error("CDP connection closed"));
      this.pending.clear();
    };
  }

  static connect(url: string): Promise<CdpClient> {
    const { promise, resolve, reject } = Promise.withResolvers<CdpClient>();
    const ws = new WebSocket(url);
    const refused = () => reject(new Error("can't connect to the browser's debugging port"));
    ws.onopen = () => resolve(new CdpClient(ws));
    ws.onerror = refused;
    ws.onclose = refused;
    return promise;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`CDP ${method} timed out`));
    }, CDP_CALL_TIMEOUT_MS);
    this.pending.set(id, {
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  close(): void {
    if (!this.closed) this.ws.close();
  }
}

/** `port` and browser websocket path from Chromium's `DevToolsActivePort` file, or null while it's incomplete. */
export function parseDevToolsActivePort(text: string): { port: number; path: string } | null {
  const [portLine, path] = text.split(/\r?\n/);
  const port = Number(portLine);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !path?.startsWith("/")) return null;
  return { port, path };
}

/** Overwrite a file with zeros, then unlink it. Missing files are fine. */
export async function shredFile(path: string): Promise<void> {
  try {
    const { size } = await stat(path);
    const fh = await open(path, "r+");
    try {
      const chunk = new Uint8Array(Math.min(size, 1 << 16));
      for (let off = 0; off < size; off += chunk.length)
        await fh.write(chunk, 0, Math.min(chunk.length, size - off), off);
      await fh.sync();
    } finally {
      await fh.close();
    }
  } catch {
    // Gone already or unreadable: the unlink below is what matters.
  }
  await rm(path, { force: true });
}

/** Shred Chromium's cookie stores in a profile dir, then remove the whole dir. */
async function destroyProfile(dir: string): Promise<void> {
  try {
    const entries = await readdir(dir, { recursive: true });
    for (const rel of entries)
      if (/(^|\/)Cookies(-journal)?$/.test(rel)) await shredFile(join(dir, rel));
  } catch {
    // Nothing to shred; still remove below.
  }
  await rm(dir, { recursive: true, force: true });
}

/** Whether `p` settles within `ms`. */
function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), ms);
  p.then(
    () => resolve(true),
    () => resolve(true),
  ).finally(() => clearTimeout(timer));
  return promise;
}

/**
 * Open the target's login page in a throwaway browser profile and wait until the site has set every required
 * cookie. Resolves with only the target's cookies; the profile dir is gone whatever happens.
 */
export async function browserLogin(o: BrowserLoginOptions): Promise<Cookie[]> {
  if (o.signal?.aborted) throw new LoginError("canceled", "login canceled");
  const browser = pickBrowser(o);
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const dir = await mkdtemp(join(o.tmpRoot ?? tmpdir(), "wv-login-"));
  await chmod(dir, 0o700);
  const log = o.log.child({ browser: browser.name });

  // Rejects on the first of: timeout, abort, browser exit. Every wait below races against it.
  const { promise: interrupt, reject: fail } = Promise.withResolvers<never>();
  interrupt.catch(() => {});
  const timer = setTimeout(
    () =>
      fail(
        new LoginError(
          "timeout",
          `login not completed within ${Math.round(timeoutMs / 1000)} s (missing cookies)`,
        ),
      ),
    timeoutMs,
  );
  const onAbort = () => fail(new LoginError("canceled", "login canceled"));
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const step = <T>(p: Promise<T>): Promise<T> => Promise.race([p, interrupt]);

  let proc: BrowserProcess | null = null;
  let exited = false;
  let cdp: CdpClient | null = null;
  try {
    const argv = [browser.executable, ...browserArgs(dir, o.target.loginUrl)];
    try {
      proc = (o.spawn ?? defaultSpawn)(argv, o.env);
    } catch (e) {
      throw new LoginError("no-browser", `can't start ${browser.name}: ${(e as Error).message}`);
    }
    log.info("login window opened");
    let started = false;
    const launched = proc;
    void proc.exited.then(async () => {
      exited = true;
      if (started) {
        fail(
          new LoginError(
            "browser-exited",
            "the login window was closed before the login completed",
          ),
        );
        return;
      }
      // Chromium prints its reason (no display, bad flags) as `[pid:…:ERROR:…] message` lines.
      const reason = ((await launched.stderrTail?.()) ?? "")
        .split("\n")
        .map((l) => l.replace(/^\[[^\]]*\]\s*/, "").trim())
        .filter(Boolean)
        .slice(-2)
        .join("; ");
      log.warn("login browser exited before opening", { stderr: reason });
      fail(
        new LoginError(
          "browser-exited",
          `${browser.name} exited before the login window opened${reason ? `: ${reason}` : ""}`,
        ),
      );
    });

    let endpoint: { port: number; path: string } | null = null;
    while (!endpoint) {
      endpoint = parseDevToolsActivePort(
        await readFile(join(dir, "DevToolsActivePort"), "utf8").catch(() => ""),
      );
      if (!endpoint) await step(Bun.sleep(PORT_FILE_POLL_MS));
    }
    started = true;
    try {
      cdp = await step(CdpClient.connect(`ws://127.0.0.1:${endpoint.port}${endpoint.path}`));
    } catch (e) {
      if (e instanceof LoginError) throw e;
      throw new LoginError("browser-exited", (e as Error).message);
    }
    const client = cdp;

    let polls = 0;
    for (;;) {
      let all: Cookie[];
      try {
        all = parseCdpCookies(await step(client.send("Storage.getCookies")));
      } catch (e) {
        if (e instanceof LoginError) throw e;
        throw new LoginError(
          "browser-exited",
          `lost the browser connection: ${(e as Error).message}`,
        );
      }
      const kept = selectCookies(all, o.target);
      const missing = missingCookies(kept, o.target);
      if (missing.length === 0) {
        log.info("login cookies captured", { count: kept.length });
        return kept;
      }
      if (++polls % 20 === 0) log.debug("waiting for login cookies", { missing });
      await step(Bun.sleep(POLL_MS));
    }
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    if (proc && !exited) {
      const p = proc;
      if (cdp) await within(cdp.send("Browser.close"), CLOSE_GRACE_MS);
      if (!(await within(p.exited, CLOSE_GRACE_MS))) {
        p.kill("SIGTERM");
        if (!(await within(p.exited, KILL_GRACE_MS))) {
          p.kill("SIGKILL");
          await within(p.exited, KILL_GRACE_MS);
        }
      }
    }
    cdp?.close();
    await destroyProfile(dir);
    log.debug("login profile removed");
  }
}
