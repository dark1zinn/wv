# Configuration

Settings live in `~/.config/wv/config.toml`. Everything has a default, so the file only needs what you change:

```toml
[ui]
keymap = "vim"

[playback]
volume_step = 10
```

`wv config set KEY VALUE` changes one key and keeps your comments, `wv config edit` opens the file and checks it
afterwards, `wv config get KEY` prints a value, and the Settings view has the common ones. Lists are written `a,b` on
the command line. Settings marked **restart** take effect after `wv daemon restart`; the others apply at once.

## Library

| Key                           | Default                                                |                                                       |
| ----------------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| `library.root`                | `~/Music`                                              | Your music folder; downloads go here too. **restart** |
| `library.format`              | `opus`                                                 | Download format: `opus`, `m4a` or `mp3`               |
| `library.template`            | `{album_artist}/{album} ({year})/{track:02} - {title}` | Where a download goes inside the folder               |
| `library.auto_download_liked` | `false`                                                | Download every song you like                          |
| `library.embed_lyrics`        | `true`                                                 | Write lyrics into downloaded files                    |

## Playback

| Key                        | Default      |                                                                                           |
| -------------------------- | ------------ | ----------------------------------------------------------------------------------------- |
| `playback.volume_step`     | `5`          | Percent per volume key press                                                              |
| `playback.gapless`         | `true`       | No gap between tracks                                                                     |
| `playback.normalize`       | `replaygain` | `replaygain` (uses the files' tags), `loudnorm` (evens out everything, more CPU) or `off` |
| `playback.autoplay`        | `true`       | Go on with similar songs when the queue ends                                              |
| `playback.resume_on_start` | `false`      | Start playing when the daemon starts                                                      |
| `playback.eq.preset`       | `flat`       | `flat`, `bass`, `vocal`, `treble` or `custom`                                             |
| `playback.eq.custom`       | ten zeros    | Gain in dB for ten bands, low to high, with `preset = "custom"`                           |

## Where songs come from

| Key                       | Default           |                                                                                        |
| ------------------------- | ----------------- | -------------------------------------------------------------------------------------- |
| `sources.order`           | `local,ytmusic`   | The first source that has a song plays it                                              |
| `sources.spotify.enabled` | `false`           | Play from Spotify (needs Premium): [accounts.md](accounts.md#spotify-as-a-source)      |
| `sources.spotify.engine`  | `spotify-connect` | `spotify-connect` (your Spotify apps) or `librespot`                                   |
| `sources.spotify.device`  | empty             | Name of the device to play on; empty picks one                                         |
| `ytdlp.channel`           | `stable`          | `stable` or `nightly`, for the yt-dlp wv installs. **restart**                         |
| `ytdlp.js_runtime`        | empty             | JavaScript runtime for yt-dlp, e.g. `node:/usr/bin/node`; empty finds one. **restart** |
| `ytdlp.allow_self_bun`    | `false`           | Let yt-dlp use wv's own runtime (yt-dlp doesn't support it). **restart**               |

## Accounts

| Key                                             | Default               |                                                                         |
| ----------------------------------------------- | --------------------- | ----------------------------------------------------------------------- |
| `providers.metadata`                            | `spotify-web,ytmusic` | Which login wins when several serve the same account. **restart**       |
| `providers.spotify_web.enabled`                 | `true`                | Spotify through its web player (unofficial). **restart**                |
| `providers.spotify_web.manifest_url`            | empty                 | Another address for the web player's update file. **restart**           |
| `providers.spotify_web.allow_unsigned_manifest` | `false`               | Accept that file without wv's signature. **restart**                    |
| `providers.spotify_api.enabled`                 | `false`               | Spotify through its official API. **restart**                           |
| `providers.spotify_api.client_id`               | empty                 | Your app's Client ID. **restart**                                       |
| `providers.spotify_api.redirect_port`           | `8000`                | Port of the login's return address. **restart**                         |
| `providers.ytmusic.enabled`                     | `true`                | YouTube Music, for search and streaming too. **restart**                |
| `providers.ytmusic.logged_in`                   | `true`                | `false`: never use a YouTube Music login. **restart**                   |
| `likes.write_to`                                | `all`                 | Where a like is saved: `all`, `primary`, or a list of `spotify,ytmusic` |
| `likes.propagate`                               | `false`               | Copy likes made on one service to the other                             |
| `sync.interval`                                 | `30m`                 | How often playlists and likes are fetched                               |
| `sync.mirror_confirm_first_run`                 | `true`                | Ask before a linked playlist's first changes. **restart**               |

## Downloads

| Key                     | Default |                             |
| ----------------------- | ------- | --------------------------- |
| `downloads.concurrency` | `2`     | Downloads at a time, 1 to 8 |
| `downloads.quality`     | `best`  | `best`, `160k` or `128k`    |

## Full-screen interface

| Key                          | Default   |                                                                               |
| ---------------------------- | --------- | ----------------------------------------------------------------------------- |
| `ui.mode`                    | `classic` | What `wv` opens in: `classic` or [`zen`](tui.md#zen)                          |
| `ui.keymap`                  | `default` | `default`, `vim` or `helix`                                                   |
| `ui.theme`                   | `auto`    | `auto`, a [built-in theme](tui.md#look) or your own                           |
| `ui.icons`                   | `nerd`    | `nerd` (needs a Nerd Font), `unicode` or `ascii`                              |
| `ui.layout`                  | `auto`    | `auto`, `compact` or `wide`                                                   |
| `ui.reduce_motion`           | `false`   | No scrolling titles or animations                                             |
| `ui.mouse`                   | `true`    | Mouse support                                                                 |
| `ui.show_art`                | `true`    | Album art                                                                     |
| `ui.images.protocol`         | `auto`    | `auto`, `kitty`, `sixel`, `iterm`, `halfblock` or `none`; from the next start |
| `ui.images.tmux_passthrough` | `auto`    | `auto`, `force` or `off`; from the next start                                 |
| `ui.zen.background`          | `cover`   | Colours of the Zen layout: from the album `cover`, or the `theme`             |
| `ui.zen.lyric_lines`         | `3`       | Lyrics lines on Zen's player: `0`, `1`, `3` or `5`                            |
| `ui.zen.hints`               | `auto`    | Zen's handles and hints: `auto` (hidden while unused), `always` or `never`    |
| `ui.zen.autohide_ms`         | `4000`    | When `auto` hides them, in milliseconds; `0`: never                           |

## Integrations

What these do: [integrations](integrations/README.md).

| Key                               | Default        |                                                                   |
| --------------------------------- | -------------- | ----------------------------------------------------------------- |
| `discord.enabled`                 | `true`         | Show what plays in Discord                                        |
| `discord.show_when_paused`        | `false`        | Keep showing it while paused                                      |
| `discord.hide_local_files`        | `false`        | Not for songs from your own files                                 |
| `discord.buttons`                 | `true`         | Links to the song                                                 |
| `discord.blocklist`               | empty          | Artists, or parts of titles and albums, never to show             |
| `discord.client_id`               | empty          | Your own Discord application instead of wv's                      |
| `integrations.mpris`              | `true`         | Media keys and desktop widgets (Linux)                            |
| `integrations.notifications`      | `track-change` | `track-change`, `errors` or `off`                                 |
| `integrations.listenbrainz_token` | empty          | Your ListenBrainz token; it moves to the keyring, `""` removes it |
