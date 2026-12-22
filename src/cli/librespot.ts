import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { PROTOCOL, VERSION } from "../core/version.ts";
import { detectDistro, installHint, readOsRelease } from "../tools/install-hints.ts";
import {
  AUTHENTICATED,
  credentialsFile,
  type LibrespotBinary,
  librespotExit,
  librespotTooOld,
  librespotUser,
  MIN_LIBRESPOT,
} from "../tools/librespot.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit } from "./exit.ts";

/**
 * The CLI side of the librespot engine (PLAN §6.4): the `--onevent` hook and `wv login spotify --librespot`.
 * The hook runs for every player event and librespot waits for it, so it imports little and never lingers.
 */

/** Every variable librespot 0.8 sets for an event (src/player_event_handler.rs), besides PLAYER_EVENT. */
const EVENT_VARS = [
  "PLAY_REQUEST_ID",
  "TRACK_ID",
  "URI",
  "NAME",
  "COVERS",
  "LANGUAGE",
  "DURATION_MS",
  "IS_EXPLICIT",
  "ITEM_TYPE",
  "ARTISTS",
  "ALBUM_ARTISTS",
  "ALBUM",
  "POPULARITY",
  "NUMBER",
  "DISC_NUMBER",
  "LOCAL_FILE_PATH",
  "DESCRIPTION",
  "PUBLISH_TIME",
  "SHOW_NAME",
  "POSITION_MS",
  "VOLUME",
  "CONNECTION_ID",
  "USER_NAME",
  "CLIENT_ID",
  "CLIENT_NAME",
  "CLIENT_BRAND_NAME",
  "CLIENT_MODEL_NAME",
  "SHUFFLE",
  "REPEAT",
  "REPEAT_TRACK",
  "AUTO_PLAY",
  "FILTER",
  "SINK_STATUS",
] as const;

/** librespot blocks on the hook; a daemon that doesn't answer must not stall its player thread. */
const HOOK_TIMEOUT_MS = 2000;

/**
 * Report one librespot event to the running daemon as `librespot.event`. Never starts the daemon; returns quietly
 * when it's gone or doesn't answer. Only librespot's own variables are sent, not the rest of the environment.
 */
export async function librespotEventHook(
  env: Record<string, string | undefined>,
  socket: string,
): Promise<void> {
  const event = env.PLAYER_EVENT;
  if (!event) return;
  const vars: Record<string, string> = {};
  for (const k of EVENT_VARS) {
    const value = env[k];
    if (value !== undefined) vars[k] = value;
  }
  const frame = (id: number, method: string, params: unknown) =>
    `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
  const { promise, resolve } = Promise.withResolvers<void>();
  const deadline = setTimeout(resolve, HOOK_TIMEOUT_MS);
  const decoder = new TextDecoder();
  let buf = "";
  try {
    const s = await Bun.connect({
      unix: socket,
      socket: {
        open(s) {
          s.write(
            frame(1, "system.hello", { client: "ext", version: VERSION, protocol: PROTOCOL }),
          );
        },
        data(s, chunk) {
          buf += decoder.decode(chunk, { stream: true });
          for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            let msg: { id?: unknown; error?: unknown };
            try {
              msg = JSON.parse(line) as typeof msg;
            } catch {
              continue;
            }
            if (msg.id === 1 && msg.error === undefined) {
              s.write(frame(2, "librespot.event", { event, vars }));
            } else if (msg.id === 1 || msg.id === 2) resolve();
          }
        },
        close: () => resolve(),
        error: () => resolve(),
      },
    });
    await promise;
    s.end();
  } catch {
    // No daemon: nobody to tell.
  } finally {
    clearTimeout(deadline);
  }
}

export interface LibrespotLoginOptions {
  ctx: CliContext;
  binary: () => Promise<LibrespotBinary | null>;
  systemCacheDir: string;
  openBrowser: (url: string) => void;
  /** librespot's OAuth redirect port; default its own (5588). */
  oauthPort?: number;
  /** How long the user has to approve. Default 5 min. */
  timeoutMs?: number;
  /** A free account is reported (and librespot exits) just after logging in; wait this long for it. Default 1500 ms. */
  settleMs?: number;
}

const DEFAULT_OAUTH_PORT = 5588;
const CREDENTIALS_WAIT_MS = 5000;
const KILL_TIMEOUT_MS = 2000;

/**
 * Log librespot in with its own OAuth flow: it prints the authorization URL, listens on 127.0.0.1 for the redirect,
 * then caches reusable credentials in `systemCacheDir`. wv opens the URL itself (and prints it), so librespot runs
 * without PATH and can't open a second tab. Returns the account name when librespot said it.
 */
export async function loginLibrespot(o: LibrespotLoginOptions): Promise<{ user: string | null }> {
  const { out } = o.ctx;
  const bin = await o.binary();
  if (!bin || librespotTooOld(bin.version)) {
    const hint = installHint("librespot", detectDistro(await readOsRelease()));
    throw new CliError(
      bin
        ? `librespot ${bin.version} is too old (wv needs ${MIN_LIBRESPOT} or newer); ${hint}`
        : `librespot isn't installed; ${hint}`,
      Exit.dependencyMissing,
    );
  }
  mkdirSync(o.systemCacheDir, { recursive: true, mode: 0o700 });
  const creds = credentialsFile(o.systemCacheDir);
  // librespot uses cached credentials instead of OAuth; keep the old ones until the new login works.
  const previous = `${creds}.previous`;
  const hadPrevious = existsSync(creds);
  if (hadPrevious) renameSync(creds, previous);
  const port = o.oauthPort ?? DEFAULT_OAUTH_PORT;

  const proc = Bun.spawn(
    [
      bin.path,
      "--enable-oauth",
      "--oauth-port",
      String(port),
      "--disable-discovery",
      "--disable-audio-cache",
      "--system-cache",
      o.systemCacheDir,
      "--name",
      "wv-login",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...o.ctx.env, PATH: "" } },
  );
  const lines: string[] = [];
  let user: string | null = null;
  const authenticated = Promise.withResolvers<void>();
  const onLine = (line: string) => {
    lines.push(line);
    const url = /^Browse to: (\S+)/.exec(line)?.[1];
    if (url) {
      out.info(`Open this page to log librespot in to Spotify:\n  ${url}`);
      out.info(
        `It redirects to 127.0.0.1:${port}; from another machine forward that port first (ssh -L ${port}:127.0.0.1:${port} <host>).`,
      );
      o.openBrowser(url);
    }
    const name = AUTHENTICATED.exec(line)?.[1];
    if (name !== undefined) {
      user = name;
      authenticated.resolve();
    }
  };
  const drained = Promise.all([readLines(proc.stdout, onLine), readLines(proc.stderr, onLine)]);

  let ok = false;
  try {
    const exited = proc.exited.then(() => "exit" as const);
    const first = await race(
      [authenticated.promise.then(() => "auth" as const), exited],
      o.timeoutMs ?? 300_000,
    );
    if (first === null) throw new CliError("librespot login timed out", Exit.authRequired);
    if (first === "auth") {
      const second = await race([exited], o.settleMs ?? 1500);
      const deadline = performance.now() + CREDENTIALS_WAIT_MS;
      while (second === null && !existsSync(creds) && performance.now() < deadline) {
        await Bun.sleep(50);
      }
      if (second === null && librespotUser(o.systemCacheDir) !== null) {
        ok = true;
        return { user: user || librespotUser(o.systemCacheDir) || null };
      }
    }
    await race([drained], 500);
    const why = librespotExit(lines, proc.exitCode);
    throw new CliError(
      why.reason === "premium"
        ? "librespot needs Spotify Premium; this account can't play through it"
        : `librespot login failed: ${why.message}`,
      Exit.authRequired,
    );
  } finally {
    await stopProcess(proc);
    if (ok) rmSync(previous, { force: true });
    else {
      rmSync(creds, { force: true });
      if (hadPrevious) renameSync(previous, creds);
    }
  }
}

/** The first of `promises` to settle, or null after `ms`. */
async function race<T>(promises: Promise<T>[], ms: number): Promise<T | null> {
  const timeout = Promise.withResolvers<null>();
  const timer = setTimeout(() => timeout.resolve(null), ms);
  try {
    return await Promise.race([...promises, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopProcess(proc: Bun.Subprocess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill("SIGTERM");
  if ((await race([proc.exited], KILL_TIMEOUT_MS)) === null) {
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

async function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += decoder.decode(chunk, { stream: true });
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      onLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf) onLine(buf);
}
