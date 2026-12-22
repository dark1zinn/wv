/**
 * The Web API player endpoints (PLAN §6.4 "As a source"): what the Spotify engines use to remote-control a device.
 * Every failure becomes a SpotifyPlaybackError whose reason says whether to retry, ask the user, or give up on Spotify
 * for a while.
 */
import * as v from "valibot";
import { errorText } from "../../core/net/http.ts";
import {
  type SpotifyDevice,
  type SpotifyFailure,
  type SpotifyPlayback,
  SpotifyPlaybackError,
  type SpotifyPlayerApi,
} from "../../daemon/engine/spotify.ts";
import { ProviderError } from "../errors.ts";
import { type SpotifyApiClient, SpotifyApiError } from "./client.ts";

const DeviceSchema = v.object({
  /** Null for devices the Web API can't address. */
  id: v.nullish(v.string()),
  name: v.optional(v.string(), ""),
  type: v.optional(v.string(), "Unknown"),
  is_active: v.optional(v.boolean(), false),
  is_restricted: v.optional(v.boolean(), false),
  volume_percent: v.nullish(v.number()),
  supports_volume: v.optional(v.boolean()),
});

const DevicesSchema = v.object({ devices: v.optional(v.array(v.unknown()), []) });

const ItemSchema = v.object({
  type: v.optional(v.string()),
  uri: v.optional(v.string()),
  duration_ms: v.nullish(v.number()),
  linked_from: v.nullish(v.object({ uri: v.optional(v.string()) })),
});

const PlaybackSchema = v.object({
  device: v.optional(v.unknown()),
  is_playing: v.optional(v.boolean(), false),
  progress_ms: v.nullish(v.number()),
  currently_playing_type: v.optional(v.string()),
  item: v.nullish(v.unknown()),
});

function mapDevice(raw: unknown): SpotifyDevice | null {
  const d = v.safeParse(DeviceSchema, raw);
  if (!d.success) return null;
  const o = d.output;
  return {
    id: o.id ?? "",
    name: o.name,
    type: o.type,
    active: o.is_active,
    restricted: o.is_restricted,
    volume: o.supports_volume === false ? null : (o.volume_percent ?? null),
  };
}

function mapPlayback(raw: unknown): SpotifyPlayback | null {
  // 204: nothing plays anywhere (and no device is active).
  if (raw === undefined || raw === null) return null;
  const p = v.parse(PlaybackSchema, raw);
  const device = mapDevice(p.device);
  if (!device) return null;
  const item = v.safeParse(ItemSchema, p.item);
  // Ads, episodes and unknown items aren't ours whatever they are; their URI is never a track's.
  const track =
    item.success && (item.output.type ?? "track") === "track" && p.currently_playing_type !== "ad"
      ? item.output
      : null;
  const uri = track?.uri?.startsWith("spotify:track:") ? track.uri : null;
  return {
    device,
    playing: p.is_playing,
    uri,
    linkedFromUri: uri ? (track?.linked_from?.uri ?? null) : null,
    progressMs: Math.max(0, p.progress_ms ?? 0),
    durationMs: item.success ? (item.output.duration_ms ?? null) : null,
  };
}

/** Spotify's player `error.reason`s that mean the device can't be remote-controlled. */
const RESTRICTED_REASONS: Record<string, true> = {
  REMOTE_CONTROL_DISALLOW: true,
  DEVICE_NOT_CONTROLLABLE: true,
  VOLUME_CONTROL_DISALLOW: true,
};

/** What the user reads; the other reasons keep Spotify's own words. */
const MESSAGES: Partial<Record<SpotifyFailure, string>> = {
  premium: "remote control needs Spotify Premium",
  "no-device": "the Spotify device went offline",
  restricted: "this Spotify device refuses remote control",
  auth: "log in again with `wv login spotify --api`",
  "rate-limited": "Spotify is limiting requests",
};

/** Classifies a failed player request; for `play` a bad request is about the track. */
function playbackError(e: unknown, op: "play" | "other"): SpotifyPlaybackError {
  if (e instanceof SpotifyPlaybackError) return e;
  const msg = errorText(e);
  const fail = (reason: SpotifyFailure, retryAfterMs?: number) =>
    new SpotifyPlaybackError(reason, MESSAGES[reason] ?? msg, retryAfterMs, { cause: e });
  if (!(e instanceof ProviderError)) return fail("unavailable");
  const reason = e instanceof SpotifyApiError ? e.reason : undefined;
  if (reason === "PREMIUM_REQUIRED" || /premium/i.test(msg)) return fail("premium");
  if (reason === "NO_ACTIVE_DEVICE") return fail("no-device");
  if (reason !== undefined && RESTRICTED_REASONS[reason]) return fail("restricted");
  switch (e.kind) {
    case "auth":
      return fail("auth");
    case "rate-limited":
      return fail("rate-limited", e.retryAfterMs);
    case "network":
    case "parse":
      return fail("unavailable");
    case "forbidden":
      // "Insufficient client scope": logged in before the playback scopes were asked for.
      if (/scope/i.test(msg)) return fail("auth");
      return fail("restricted");
    case "unavailable":
      if (e.status === 404) return fail("no-device");
      // "Invalid track uri", "Non supported context uri" and the like: this track, not Spotify.
      if (e.status === 400 && op === "play") return fail("track");
      return fail("unavailable");
  }
}

export function createSpotifyPlayer(client: SpotifyApiClient): SpotifyPlayerApi {
  async function command(
    op: "play" | "other",
    path: string,
    query: Record<string, string | number>,
    body?: unknown,
  ): Promise<void> {
    try {
      await client.request("PUT", path, { query, ...(body !== undefined && { body }) });
    } catch (e) {
      throw playbackError(e, op);
    }
  }

  return {
    async devices() {
      try {
        const raw = v.parse(DevicesSchema, await client.get("me/player/devices"));
        return raw.devices.flatMap((d) => {
          const dev = mapDevice(d);
          return dev && dev.id !== "" ? [dev] : [];
        });
      } catch (e) {
        throw playbackError(e, "other");
      }
    },

    async playback() {
      try {
        return mapPlayback(await client.get("me/player", { additional_types: "episode" }));
      } catch (e) {
        throw playbackError(e, "other");
      }
    },

    play: (deviceId, uri, positionMs) =>
      command(
        "play",
        "me/player/play",
        { device_id: deviceId },
        { uris: [uri], position_ms: Math.max(0, Math.round(positionMs)) },
      ),

    resume: (deviceId) => command("other", "me/player/play", { device_id: deviceId }),

    pause: (deviceId) => command("other", "me/player/pause", { device_id: deviceId }),

    seek: (deviceId, ms) =>
      command("other", "me/player/seek", {
        position_ms: Math.max(0, Math.round(ms)),
        device_id: deviceId,
      }),

    setVolume: (deviceId, percent) =>
      command("other", "me/player/volume", {
        volume_percent: Math.min(100, Math.max(0, Math.round(percent))),
        device_id: deviceId,
      }),
  };
}
