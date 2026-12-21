/**
 * Recorded InnerTube exchanges for offline YTM tests. Each `<scenario>.json.gz` holds the raw (lightly stripped)
 * JSON responses one client call produced; `replayFetch` serves them by request key, so the real youtubei.js
 * parsers run against real payloads without network. Re-record with `bun scripts/record-ytm-fixtures.ts`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as v from "valibot";

export interface Exchange {
  key: string;
  status: number;
  /** Parsed response JSON. */
  body: unknown;
}

export interface FixtureFile {
  scenario: string;
  recordedAt: string;
  exchanges: Exchange[];
}

export const FIXTURE_DIR = import.meta.dir;

const KEY_FIELDS = [
  "query",
  "params",
  "browseId",
  "videoId",
  "playlistId",
  "continuation",
] as const;

/** Stable request identity: InnerTube endpoint + the body fields that select the content. */
export function requestKey(url: string, body: string | undefined): string {
  const u = new URL(url);
  const endpoint = u.pathname.replace(/^\/youtubei\/v1\//, "");
  const parts = [endpoint];
  const json: Record<string, unknown> = body ? (JSON.parse(body) as Record<string, unknown>) : {};
  for (const f of KEY_FIELDS) {
    const v = json[f] ?? u.searchParams.get(f) ?? undefined;
    if (typeof v === "string" && v) parts.push(`${f}=${decodeURIComponent(v)}`);
  }
  return parts.join("|");
}

/** Keys that never influence parsing but dominate payload size. */
const STRIP: Record<string, true> = {
  trackingParams: true,
  clickTrackingParams: true,
  responseContext: true,
  frameworkUpdates: true,
  loggingDirectives: true,
  streamingData: true,
  playerConfig: true,
  storyboards: true,
  playbackTracking: true,
  attestation: true,
  adPlacements: true,
  playerAds: true,
  adSlots: true,
  heartbeatParams: true,
  captions: true,
  endscreen: true,
  annotations: true,
};

const ResponseContext = v.object({
  serviceTrackingParams: v.optional(
    v.array(
      v.object({
        params: v.optional(v.array(v.object({ key: v.string(), value: v.string() })), []),
      }),
    ),
    [],
  ),
});

/** The only part of `responseContext` the client reads: whether InnerTube served the request signed in. */
function loginState(context: unknown): unknown {
  const r = v.safeParse(ResponseContext, context);
  const param = r.success
    ? r.output.serviceTrackingParams.flatMap((s) => s.params).find((p) => p.key === "logged_in")
    : undefined;
  return param ? { serviceTrackingParams: [{ service: "GFEEDBACK", params: [param] }] } : undefined;
}

export function stripResponse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripResponse);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "responseContext") {
        const state = loginState(v);
        if (state) out[k] = state;
      } else if (!STRIP[k]) {
        out[k] = stripResponse(v);
      }
    }
    return out;
  }
  return value;
}

export function loadFixtures(dir = FIXTURE_DIR): Map<string, Exchange> {
  const map = new Map<string, Exchange>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json.gz")) continue;
    const file = JSON.parse(
      new TextDecoder().decode(Bun.gunzipSync(readFileSync(join(dir, name)))),
    ) as FixtureFile;
    for (const ex of file.exchanges) map.set(ex.key, ex);
  }
  return map;
}

export function inputUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/** A `fetch` serving recorded exchanges; unknown requests fail loudly (tests must not hit the network). */
export function replayFetch(fixtures = loadFixtures()): typeof fetch {
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? init.body : undefined;
    const key = requestKey(inputUrl(input), body);
    const ex = fixtures.get(key);
    if (!ex) throw new Error(`no recorded YTM exchange for ${key}`);
    return new Response(JSON.stringify(ex.body), {
      status: ex.status,
      headers: { "content-type": "application/json" },
    });
  };
  return f as typeof fetch;
}
