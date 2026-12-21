import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ConnectOptions,
  ConnectError,
  connect,
  DaemonRestartingError,
  type RpcClient,
} from "./client.ts";

/** Connect to wvd, starting it when it isn't running (PLAN §3 "Daemon auto-start"). */

export class DaemonUnavailableError extends Error {
  constructor(
    message: string,
    readonly logFile?: string,
  ) {
    super(message);
    this.name = "DaemonUnavailableError";
  }
}

export interface AutostartOptions extends ConnectOptions {
  /** Start the daemon when nothing answers. False = `--no-daemon`. */
  autostart: boolean;
  lockFile: string;
  logFile: string;
  /** Command that runs the daemon in the foreground, e.g. `[wv, "daemon"]`. */
  daemonArgv: string[];
  env?: Record<string, string | undefined>;
  /** How long to wait for a freshly started daemon. Default 3000 ms. */
  startTimeoutMs?: number;
}

const POLL_MS = 20;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}

/** Take the spawn lock (O_CREAT|O_EXCL holding our PID). Returns false when another live process holds it. */
function takeLock(lockFile: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
      const pid = Number.parseInt(readFileSync(lockFile, "utf8"), 10);
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return false;
      unlinkSync(lockFile); // Stale: its owner died mid-start.
    }
  }
  return false;
}

function isDown(e: unknown): boolean {
  return (
    e instanceof ConnectError &&
    (e.code === "ENOENT" || e.code === "ECONNREFUSED" || e.code === "FailedToOpenSocket")
  );
}

async function waitForSocket(opts: ConnectOptions, timeoutMs: number): Promise<RpcClient | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await connect(opts);
    } catch (e) {
      if (!isDown(e) && !(e instanceof DaemonRestartingError)) throw e;
    }
    await Bun.sleep(POLL_MS);
  }
  return null;
}

export async function connectOrStart(opts: AutostartOptions): Promise<RpcClient> {
  try {
    return await connect(opts);
  } catch (e) {
    // An older daemon is exiting so this client's version can take over: wait for its socket to go away.
    if (e instanceof DaemonRestartingError) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && (await Bun.file(opts.socket).exists()))
        await Bun.sleep(POLL_MS);
    } else if (!isDown(e)) {
      throw e;
    }
  }
  if (!opts.autostart)
    throw new DaemonUnavailableError("the daemon isn't running (--no-daemon given)");

  mkdirSync(dirname(opts.lockFile), { recursive: true, mode: 0o700 });
  const owner = takeLock(opts.lockFile);
  try {
    if (owner) {
      mkdirSync(dirname(opts.logFile), { recursive: true, mode: 0o700 });
      const logFd = openSync(opts.logFile, "a", 0o600);
      try {
        const proc = Bun.spawn(opts.daemonArgv, {
          detached: true,
          stdio: ["ignore", logFd, logFd],
          env: { ...(opts.env ?? process.env) },
        });
        proc.unref();
      } finally {
        closeSync(logFd);
      }
    }
    const client = await waitForSocket(opts, opts.startTimeoutMs ?? 3000);
    if (client) return client;
    throw new DaemonUnavailableError("the daemon didn't come up within 3 s", opts.logFile);
  } finally {
    if (owner) unlinkSync(opts.lockFile);
  }
}
