import * as v from "valibot";
import { parseDuration } from "../time.ts";

/**
 * Config schema (PLAN §15). Every key is optional; `v.optional(schema, default)` makes parsing `{}` produce the
 * full default config, so defaults live in exactly one place.
 */

const providerId = v.picklist(["spotify-web", "spotify-api", "ytmusic", "local"]);
const sourceId = v.picklist(["local", "ytmusic", "spotify"]);
const duration = v.pipe(
  v.string(),
  v.check((s) => parseDuration(s) !== null, 'expected a duration like "30m", "2h" or "45s"'),
);
const port = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));
const nonEmptyUnique = <T extends v.GenericSchema<string>>(item: T) =>
  v.pipe(
    v.array(item),
    v.minLength(1, "list must not be empty"),
    v.check((a) => new Set(a).size === a.length, "entries must be unique"),
  );

const library = v.object({
  root: v.optional(v.string(), "~/Music"),
  format: v.optional(v.picklist(["opus", "m4a", "mp3"]), "opus"),
  template: v.optional(v.string(), "{album_artist}/{album} ({year})/{track:02} - {title}"),
  auto_download_liked: v.optional(v.boolean(), false),
  embed_lyrics: v.optional(v.boolean(), true),
});

const providers = v.object({
  metadata: v.optional(nonEmptyUnique(providerId), ["spotify-web", "ytmusic"]),
  spotify_web: v.optional(
    v.object({
      enabled: v.optional(v.boolean(), true),
      manifest_url: v.optional(v.string(), ""),
      allow_unsigned_manifest: v.optional(v.boolean(), false),
    }),
    {},
  ),
  spotify_api: v.optional(
    v.object({
      enabled: v.optional(v.boolean(), false),
      client_id: v.optional(v.string(), ""),
      redirect_port: v.optional(port, 8000),
    }),
    {},
  ),
  ytmusic: v.optional(
    v.object({
      enabled: v.optional(v.boolean(), true),
      logged_in: v.optional(v.boolean(), true),
    }),
    {},
  ),
});

const sources = v.object({
  order: v.optional(nonEmptyUnique(sourceId), ["local", "ytmusic"]),
  spotify: v.optional(
    v.object({
      enabled: v.optional(v.boolean(), false),
      engine: v.optional(v.picklist(["spotify-connect", "librespot"]), "spotify-connect"),
      device: v.optional(v.string(), ""),
    }),
    {},
  ),
});

const likes = v.object({
  write_to: v.optional(
    v.union([v.picklist(["all", "primary"]), nonEmptyUnique(v.picklist(["spotify", "ytmusic"]))]),
    "all",
  ),
  propagate: v.optional(v.boolean(), false),
});

const sync = v.object({
  interval: v.optional(duration, "30m"),
  mirror_confirm_first_run: v.optional(v.boolean(), true),
});

const EQ_BANDS = 10;
const playback = v.object({
  volume_step: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50)), 5),
  gapless: v.optional(v.boolean(), true),
  normalize: v.optional(v.picklist(["off", "replaygain", "loudnorm"]), "replaygain"),
  autoplay: v.optional(v.boolean(), true),
  resume_on_start: v.optional(v.boolean(), false),
  eq: v.optional(
    v.object({
      preset: v.optional(v.picklist(["flat", "bass", "vocal", "treble", "custom"]), "flat"),
      custom: v.optional(
        v.pipe(
          v.array(v.pipe(v.number(), v.minValue(-24), v.maxValue(24))),
          v.length(EQ_BANDS, `expected ${EQ_BANDS} bands (31Hz … 16kHz)`),
        ),
        Array.from({ length: EQ_BANDS }, () => 0),
      ),
    }),
    {},
  ),
});

const downloads = v.object({
  concurrency: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(8)), 2),
  quality: v.optional(v.picklist(["best", "160k", "128k"]), "best"),
});

const ytdlp = v.object({
  channel: v.optional(v.picklist(["stable", "nightly"]), "stable"),
  js_runtime: v.optional(
    v.pipe(
      v.string(),
      v.check(
        (s) => s === "" || /^(node|quickjs|bun):.+/.test(s),
        'expected "", "node:/path", "quickjs:/path" or "bun:/path"',
      ),
    ),
    "",
  ),
  allow_self_bun: v.optional(v.boolean(), false),
});

const zen = v.object({
  background: v.optional(v.picklist(["cover", "theme"]), "cover"),
  lyric_lines: v.optional(v.picklist([0, 1, 3, 5]), 3),
  hints: v.optional(v.picklist(["auto", "always", "never"]), "auto"),
  autohide_ms: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 4000),
});

const ui = v.object({
  mode: v.optional(v.picklist(["classic", "zen"]), "classic"),
  keymap: v.optional(v.picklist(["default", "vim", "helix"]), "default"),
  theme: v.optional(v.string(), "auto"),
  icons: v.optional(v.picklist(["nerd", "unicode", "ascii"]), "nerd"),
  reduce_motion: v.optional(v.boolean(), false),
  mouse: v.optional(v.boolean(), true),
  show_art: v.optional(v.boolean(), true),
  layout: v.optional(v.picklist(["auto", "compact", "wide"]), "auto"),
  images: v.optional(
    v.object({
      protocol: v.optional(
        v.picklist(["auto", "kitty", "sixel", "iterm", "halfblock", "none"]),
        "auto",
      ),
      tmux_passthrough: v.optional(v.picklist(["auto", "force", "off"]), "auto"),
    }),
    {},
  ),
  zen: v.optional(zen, {}),
});

const discord = v.object({
  enabled: v.optional(v.boolean(), true),
  client_id: v.optional(v.string(), ""),
  show_when_paused: v.optional(v.boolean(), false),
  hide_local_files: v.optional(v.boolean(), false),
  buttons: v.optional(v.boolean(), true),
  blocklist: v.optional(v.array(v.string()), []),
});

const integrations = v.object({
  mpris: v.optional(v.boolean(), true),
  notifications: v.optional(v.picklist(["off", "track-change", "errors"]), "track-change"),
  listenbrainz_token: v.optional(v.string(), ""),
});

export const ConfigSchema = v.object({
  library: v.optional(library, {}),
  providers: v.optional(providers, {}),
  sources: v.optional(sources, {}),
  likes: v.optional(likes, {}),
  sync: v.optional(sync, {}),
  playback: v.optional(playback, {}),
  downloads: v.optional(downloads, {}),
  ytdlp: v.optional(ytdlp, {}),
  ui: v.optional(ui, {}),
  discord: v.optional(discord, {}),
  integrations: v.optional(integrations, {}),
});

export type Config = v.InferOutput<typeof ConfigSchema>;
