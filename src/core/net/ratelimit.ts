/** Request pacing shared by every provider client (PLAN §23: shared token bucket per provider). */

/** At most `requests` request starts in any `windowMs`; waits get up to `jitterMs` extra. */
export interface RateLimit {
  requests: number;
  windowMs: number;
  jitterMs: number;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = { now: Date.now, sleep: (ms) => Bun.sleep(ms) };

/**
 * Token bucket of `requests` tokens where each token comes back `windowMs` after it was spent, so no window of that
 * length ever sees more than `requests` starts. Callers are served strictly in order.
 */
export function createRateLimiter(limit: RateLimit, clock: Clock = realClock): () => Promise<void> {
  const spent: number[] = [];
  let tail: Promise<void> = Promise.resolve();
  return () => {
    tail = tail.then(async () => {
      if (spent.length >= limit.requests) {
        const oldest = spent.shift() ?? 0;
        const wait = oldest + limit.windowMs - clock.now();
        if (wait > 0) await clock.sleep(wait + Math.random() * limit.jitterMs);
      }
      spent.push(clock.now());
    });
    return tail;
  };
}
