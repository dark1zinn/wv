import { RpcCode, RpcError } from "../../ipc/errors.ts";
import { ProviderError } from "../../providers/errors.ts";
import { isProviderWide } from "../resolve.ts";

/**
 * Provider failures arrive two ways: provider clients throw `ProviderError`, and YouTube Music (behind its worker)
 * throws the `RpcError` it maps them to. These classify both.
 */

/** The credentials are dead: the provider needs a new login. */
export function isAuthFailure(e: unknown): e is Error {
  return (
    (e instanceof ProviderError && e.kind === "auth") ||
    (e instanceof RpcError && e.code === RpcCode.AUTH_REQUIRED)
  );
}

/** Every further request to the provider would fail the same way right now (throttled, offline). */
export function isProviderWideFailure(e: unknown): boolean {
  if (e instanceof ProviderError) return e.kind === "rate-limited" || e.kind === "network";
  return e instanceof RpcError && isProviderWide(e);
}
