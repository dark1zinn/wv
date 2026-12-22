import * as v from "valibot";
import type { AudioFormat } from "../types.ts";
import type { ResolvedStream } from "../../tools/ytdlp.ts";

/**
 * Stream URLs straight from YouTube's player endpoint, as the visionOS app asks for them: that client gets plain URLs,
 * with no JavaScript challenge to solve, so a track starts in about 1.5 s where yt-dlp needs 7–10. It is a shortcut and
 * nothing more: any failure here means "ask yt-dlp" (daemon/streams.ts), which follows YouTube's changes for us.
 * Always anonymous; the account's cookies never go into these requests.
 */

export type DirectStreamFailure =
  /** YouTube wants a sign-in, whatever the visitor id. */
  | "bot-check"
  /** This video isn't available this way (age limit, region, live, removed). */
  | "video"
  /** No answer, or one that doesn't look like it used to. */
  | "broken";

export class DirectStreamError extends Error {
  constructor(
    readonly kind: DirectStreamFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "DirectStreamError";
  }
}

export interface DirectStreamsOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The visitor id, kept across restarts. YouTube decides per id: with most, every stream works; with about one in
   * four, no URL ever serves more than its start. So one that works is worth keeping and one that doesn't is replaced.
   */
  visitor: { get(): string | null; set(id: string | null): void };
}

const API = "https://www.youtube.com/youtubei/v1/";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
/** As in yt-dlp's `visionos` client (extractor/youtube/_base.py). */
const CLIENT = {
  clientName: "VISIONOS",
  clientVersion: "1.02",
  deviceMake: "Apple",
  deviceModel: "RealityDevice17,1",
  userAgent: USER_AGENT,
  osName: "visionOS",
  osVersion: "26.5.23O471",
  hl: "en",
  timeZone: "UTC",
  utcOffsetMinutes: 0,
};
const CLIENT_ID = "101";
const REQUEST_TIMEOUT_MS = 5000;
/** A fresh URL answers 403 for its first second or so (at most 1.4 s seen); one that takes longer never opens up. */
const USABLE_POLL_MS = 150;
const USABLE_TIMEOUT_MS = 2500;
/** Visitor ids tried for one stream. */
const MAX_VISITORS = 3;

/** The visitor id is the problem: another one may do. */
class VisitorError extends DirectStreamError {}

const VisitorSchema = v.object({ responseContext: v.object({ visitorData: v.string() }) });
const FormatSchema = v.object({
  itag: v.number(),
  /** Missing when the URL needs a signature, which this client's never do. */
  url: v.pipe(v.string(), v.url()),
  mimeType: v.string(),
  bitrate: v.number(),
  averageBitrate: v.optional(v.number()),
  contentLength: v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(1)),
  approxDurationMs: v.optional(v.pipe(v.string(), v.transform(Number))),
  isDrc: v.optional(v.boolean(), false),
  audioTrack: v.optional(v.object({ audioIsDefault: v.optional(v.boolean(), false) })),
});
type Format = v.InferOutput<typeof FormatSchema>;
const PlayerSchema = v.object({
  playabilityStatus: v.object({ status: v.string(), reason: v.optional(v.string(), "") }),
  streamingData: v.optional(v.object({ adaptiveFormats: v.optional(v.array(v.unknown()), []) })),
  videoDetails: v.optional(v.object({ videoId: v.string(), isLive: v.optional(v.boolean()) })),
});

/** The format yt-dlp's `STREAM_FORMAT` would pick: best opus, else best AAC, in the video's own language. */
function pickFormat(raw: unknown[]): Format | null {
  const audio = raw
    .map((f) => v.safeParse(FormatSchema, f))
    .filter((r) => r.success)
    .map((r) => r.output)
    .filter(
      (f) => f.mimeType.startsWith("audio/") && !f.isDrc && f.audioTrack?.audioIsDefault !== false,
    )
    .sort((a, b) => b.bitrate - a.bitrate);
  return (
    audio.find((f) => f.mimeType.includes("opus")) ??
    audio.find((f) => f.mimeType.startsWith("audio/mp4")) ??
    null
  );
}

function audioFormat(f: Format): AudioFormat {
  const [, container, codec] = /^audio\/(\w+); codecs="([^"]+)"/.exec(f.mimeType) ?? [];
  return {
    ...(codec ? { codec } : {}),
    ...(container ? { container: container === "mp4" ? "m4a" : container } : {}),
    bitrateKbps: Math.round((f.averageBitrate ?? f.bitrate) / 1000),
  };
}

export class DirectStreams {
  readonly #o: DirectStreamsOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  /** One visitor request at a time (prefetches come in pairs). */
  #visitor: Promise<string> | null = null;

  constructor(opts: DirectStreamsOptions) {
    this.#o = opts;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => Bun.sleep(ms));
  }

  /** The video's audio stream, usable right away. Every failure is a DirectStreamError. */
  async resolve(videoId: string): Promise<ResolvedStream> {
    for (let attempt = 1; ; attempt++) {
      const visitor = this.#o.visitor.get() ?? (await this.#newVisitor());
      try {
        const format = await this.#format(videoId, visitor);
        await this.#usable(format);
        return this.#stream(format);
      } catch (e) {
        if (!(e instanceof VisitorError)) throw e;
        // Unless a stream resolved at the same time replaced it already.
        if (this.#o.visitor.get() === visitor) this.#o.visitor.set(null);
        if (attempt === MAX_VISITORS) throw e;
      }
    }
  }

  #stream(format: Format): ResolvedStream {
    const expire = Number(new URL(format.url).searchParams.get("expire"));
    if (!(expire > 0)) throw new DirectStreamError("broken", "the stream URL has no expiry");
    return {
      url: format.url,
      headers: { "User-Agent": USER_AGENT },
      expiresAt: expire * 1000,
      format: audioFormat(format),
      formatId: String(format.itag),
      durationMs: format.approxDurationMs ?? null,
      availableAt: this.#now(),
    };
  }

  async #format(videoId: string, visitorData: string): Promise<Format> {
    const r = v.safeParse(
      PlayerSchema,
      await this.#post("player", visitorData, {
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
      }),
    );
    if (!r.success) throw new DirectStreamError("broken", "unexpected player answer");
    const { playabilityStatus: status, streamingData, videoDetails } = r.output;
    if (status.status !== "OK") {
      const bot = status.status === "LOGIN_REQUIRED" && /bot/i.test(status.reason);
      const reason = status.reason || status.status;
      throw bot ? new VisitorError("bot-check", reason) : new DirectStreamError("video", reason);
    }
    if (videoDetails && videoDetails.videoId !== videoId)
      throw new DirectStreamError("broken", "the answer is about another video");
    if (videoDetails?.isLive) throw new DirectStreamError("video", "live stream");
    const format = pickFormat(streamingData?.adaptiveFormats ?? []);
    if (!format) throw new DirectStreamError("broken", "no plain audio URL in the player answer");
    return format;
  }

  /**
   * Wait until YouTube serves the URL. The middle is asked too: with a bad visitor id a URL serves its start and refuses
   * the rest, which would only show once the track is playing.
   */
  async #usable(f: Format): Promise<void> {
    const until = this.#now() + USABLE_TIMEOUT_MS;
    const serves = async (at: number) => {
      const res = await this.#request(f.url, {
        headers: { "User-Agent": USER_AGENT, Range: `bytes=${at}-${at}` },
      });
      await res.body?.cancel();
      return res.status === 206;
    };
    while (!(await Promise.all([serves(0), serves(f.contentLength >> 1)])).every(Boolean)) {
      if (this.#now() >= until)
        throw new VisitorError("broken", "YouTube doesn't serve the stream URL");
      await this.#sleep(USABLE_POLL_MS);
    }
  }

  #newVisitor(): Promise<string> {
    this.#visitor ??= (async () => {
      const r = v.safeParse(VisitorSchema, await this.#post("visitor_id", null, {}));
      if (!r.success) throw new DirectStreamError("broken", "unexpected visitor answer");
      const id = r.output.responseContext.visitorData;
      this.#o.visitor.set(id);
      return id;
    })().finally(() => {
      this.#visitor = null;
    });
    return this.#visitor;
  }

  async #post(endpoint: string, visitorData: string | null, body: object): Promise<unknown> {
    const res = await this.#request(`${API}${endpoint}?prettyPrint=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        Origin: "https://www.youtube.com",
        "X-YouTube-Client-Name": CLIENT_ID,
        "X-YouTube-Client-Version": CLIENT.clientVersion,
        ...(visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
      },
      body: JSON.stringify({
        ...body,
        context: { client: { ...CLIENT, ...(visitorData ? { visitorData } : {}) } },
      }),
    });
    if (!res.ok) throw new DirectStreamError("broken", `HTTP ${res.status} from ${endpoint}`);
    return res.json().catch((e: unknown) => {
      throw new DirectStreamError("broken", `invalid JSON from ${endpoint}`, { cause: e });
    });
  }

  async #request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.#fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (e) {
      throw new DirectStreamError("broken", "YouTube is unreachable", { cause: e });
    }
  }
}
