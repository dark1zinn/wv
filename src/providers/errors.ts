import type { ProviderId } from "./types.ts";

/**
 * Failures of a provider client, classified so the daemon can map them to RPC errors (PLAN §11, §23):
 * - `auth`: the stored credentials are dead (cookie expired, `invalid_grant`); the provider needs a new login.
 * - `network`: the service can't be reached.
 * - `rate-limited`: HTTP 429 or an equivalent throttle; `retryAfterMs` when the service says.
 * - `unavailable`: the service answered with an error for this request.
 * - `parse`: the response didn't have the expected shape.
 * - `forbidden`: the account/tier can't use this endpoint (e.g. Spotify Web API Personal tier limits).
 */
export type ProviderErrorKind =
  "auth" | "network" | "rate-limited" | "unavailable" | "parse" | "forbidden";

export class ProviderError extends Error {
  override readonly name = "ProviderError";
  readonly provider: ProviderId;
  readonly kind: ProviderErrorKind;
  readonly retryAfterMs?: number;
  readonly status?: number;

  constructor(
    provider: ProviderId,
    kind: ProviderErrorKind,
    message: string,
    opts: { retryAfterMs?: number; status?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: opts.cause });
    this.provider = provider;
    this.kind = kind;
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.status !== undefined) this.status = opts.status;
  }
}
