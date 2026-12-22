import { selfArgv } from "../core/self.ts";
import { outdatedDaemon } from "../core/version.ts";
import {
  ConnectError,
  connect,
  DaemonRestartingError,
  ProtocolMismatchError,
  type RpcClient,
} from "../ipc/client.ts";
import { connectOrStart, DaemonUnavailableError, waitSocketGone } from "../ipc/autostart.ts";
import { RpcCode, RpcError } from "../ipc/errors.ts";
import type { CliContext } from "./context.ts";
import { CliError, Exit, type ExitCode } from "./exit.ts";

/** RPC error code → CLI exit code (PLAN §16). */
const EXIT_BY_CODE: Record<number, ExitCode> = {
  [RpcCode.INVALID_PARAMS]: Exit.usage,
  [RpcCode.NOT_FOUND]: Exit.notFound,
  [RpcCode.AMBIGUOUS]: Exit.ambiguous,
  [RpcCode.AUTH_REQUIRED]: Exit.authRequired,
  [RpcCode.DEPENDENCY_MISSING]: Exit.dependencyMissing,
  [RpcCode.PROVIDER_ERROR]: Exit.provider,
};

export function rpcToCliError(e: RpcError): CliError {
  const data = typeof e.data === "object" && e.data !== null ? { ...e.data } : undefined;
  const hint =
    data && "hint" in data && typeof data.hint === "string" ? `\n  fix: ${data.hint}` : "";
  return new CliError(`${e.message}${hint}`, EXIT_BY_CODE[e.code] ?? Exit.error, data);
}

function socketPath(ctx: CliContext): string {
  return ctx.globals.socket ?? ctx.paths.socket;
}

/** Connect (auto-starting the daemon unless --no-daemon); connection failures become CliErrors with exit codes. */
export async function openDaemon(ctx: CliContext, client: "cli" | "tui"): Promise<RpcClient> {
  try {
    return await connectOrStart({
      socket: socketPath(ctx),
      client,
      autostart: !ctx.globals.noDaemon,
      lockFile: ctx.paths.lockFile,
      logFile: ctx.paths.logFile,
      daemonArgv: [...selfArgv(), "daemon"],
      env: ctx.env,
    });
  } catch (e) {
    if (e instanceof DaemonUnavailableError) {
      throw new CliError(
        `${e.message}${e.logFile ? `; see ${e.logFile} (wv daemon logs)` : ""}`,
        Exit.daemonUnavailable,
      );
    }
    if (e instanceof ProtocolMismatchError) throw new CliError(e.message, Exit.daemonUnavailable);
    throw e;
  }
}

/** Connect (auto-starting the daemon unless --no-daemon), run `fn`, and translate failures into exit codes. */
export async function withDaemon<T>(
  ctx: CliContext,
  fn: (client: RpcClient) => Promise<T>,
): Promise<T> {
  const client = await openDaemon(ctx, "cli");
  const outdated = outdatedDaemon(client.hello.daemonVersion);
  if (outdated && !ctx.out.json) ctx.out.error(`wv: ${outdated}`);
  try {
    return await fn(client);
  } catch (e) {
    throw e instanceof RpcError ? rpcToCliError(e) : e;
  } finally {
    client.close();
  }
}

/** Connect only if the daemon already runs; null otherwise. */
export async function connectIfRunning(ctx: CliContext): Promise<RpcClient | null> {
  try {
    return await connect({ socket: socketPath(ctx), client: "cli" });
  } catch (e) {
    if (e instanceof ConnectError) return null;
    // An older daemon that exits because this client is newer.
    if (e instanceof DaemonRestartingError) {
      await waitSocketGone(socketPath(ctx), 5000);
      return null;
    }
    throw e;
  }
}
