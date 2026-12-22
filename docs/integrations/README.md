# Integrations

wv's daemon talks to the desktop on its own (media keys, Discord, notifications, scrobbling); status bars read from
the CLI. Everything here is optional and fails quietly: no Discord, no D-Bus or no `notify-send` never affects
playback.

## Status bars

| Bar        | Guide                          | Uses                                             |
| ---------- | ------------------------------ | ------------------------------------------------ |
| Waybar     | [waybar.md](waybar.md)         | `wv events --waybar` (JSON) or `--format` (text) |
| Polybar    | [polybar.md](polybar.md)       | `wv events --format`, `tail = true`              |
| tmux       | [tmux.md](tmux.md)             | `wv status --format` in `status-right`           |
| SketchyBar | [sketchybar.md](sketchybar.md) | `wv events --format` feeding `sketchybar --set`  |

### `wv events`

A stream that never ends on its own. It prints the current player state at once, then one line per change.

```sh
wv events                                  # NDJSON: {"v":1,"topic":"player.state","data":{…}}
wv events --topics player,track,toast      # pick topics
wv events --format '{artist} — {title}'    # one text line per visible change
wv events --waybar --format '{icon} {title}' --tooltip '{artists}\n{album}'   # \n: new line
```

- **Topics** (`--topics`, comma-separated; default `player,track`): `player` (player.state), `position`
  (player.position), `track` (track.changed), `queue`, `library`, `toast`, `auth`, `sync`, `download`, `config`,
  `discord`. Full names (`queue.changed`) work too. An unknown topic exits with status 2.
- **Change-only:** repeated identical events (a track loading sends several) are printed once. A playing position
  that just moved on with time is not a change; a seek is.
- **`--format`:** the placeholders of `wv status --format`: `{title}`, `{artist}`, `{artists}`, `{album}`, `{year}`,
  `{status}`, `{icon}`, `{position}`, `{duration}`, `{volume}`, `{muted}`, `{shuffle}`, `{repeat}`, `{source}`,
  `{index}`, `{length}`. The line is empty while nothing plays (bars hide an empty module). With `{position}` the line
  is redrawn every second while playing. The line follows the player, so `--topics` is refused here (status 2).
- **`--waybar`:** each line is Waybar's JSON, `{"text", "tooltip", "class", "alt"}`. Text and tooltip are
  Pango-escaped. `class` and `alt` are `playing`, `paused`, `stopped`, or `offline` while the daemon isn't running.
  The default format is `{artist} — {title}`; `--tooltip` defaults to title, artists and album on three lines
  (`\n` in `--tooltip` starts a new line).
- **Daemon restarts:** when the daemon stops, the stream prints a stopped state (`offline` for `--waybar`, an empty
  line for `--format`), says so once on stderr, and reconnects when the daemon is back. It never starts the daemon
  while waiting. Only the very first connection may start it, like any other command; `--no-daemon` turns that off
  too. Bars should pass `--no-daemon` so a bar restart doesn't bring back a daemon you stopped.
- **Exit:** quietly (status 0) on SIGINT, SIGTERM, or when the reader goes away. A daemon newer than the CLI (after
  an upgrade) ends the stream with status 6; let the bar restart it.

`wv status --format '…'` prints one line and exits. It starts the daemon when it isn't running unless you pass
`--no-daemon`, in which case it exits with status 6 and prints nothing on stdout.

### `wv lyrics`

`wv lyrics` prints the current track's lyrics (`--json`: the daemon's lyrics object). `wv lyrics --follow` prints each
synced line as it is sung, across pauses, seeks and track changes. Lyrics come from LRCLIB, then from YouTube Music
(plain text, no timing) for tracks linked to a video.

## Media keys and desktop widgets (MPRIS, Linux)

The daemon registers `org.mpris.MediaPlayer2.wv` on the session bus, so media keys, desktop media widgets and
`playerctl` see and drive it:

```sh
playerctl --player=wv play-pause
playerctl --player=wv metadata --format '{{ artist }} — {{ title }}'
```

| Key                  | Default |                                 |
| -------------------- | ------- | ------------------------------- |
| `integrations.mpris` | `true`  | `false` removes wv from the bus |

## Discord Rich Presence

Shows "Listening to …" with the song, artist, cover and a progress bar. Works with the Discord desktop app (also
Flatpak and Snap), Vesktop and arRPC.

```sh
wv discord              # status
wv discord off          # stop showing presence (`wv discord on` brings it back)
wv discord private      # hide it until `wv discord private off`, without changing the config
```

| Key                        | Default |                                                                                                  |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `discord.enabled`          | `true`  | show presence while Discord runs                                                                 |
| `discord.show_when_paused` | `false` | `true` keeps the song with "Paused"; `false` clears presence                                     |
| `discord.hide_local_files` | `false` | no presence for tracks that only exist as local files                                            |
| `discord.buttons`          | `true`  | "Open in Spotify" / "Open in YT Music" buttons (public links only)                               |
| `discord.blocklist`        | `[]`    | hide tracks: an entry matches an artist exactly (ignoring case), or any part of a title or album |
| `discord.client_id`        | `""`    | your own Discord application id instead of wv's                                                  |

## Desktop notifications

`notify-send` on Linux, `osascript` on macOS. One wv notification at a time, replaced rather than stacked.

| Key                          | Default          |                                                                               |
| ---------------------------- | ---------------- | ----------------------------------------------------------------------------- |
| `integrations.notifications` | `"track-change"` | `"track-change"`: each new track and errors; `"errors"`: errors only; `"off"` |

## ListenBrainz scrobbling

Sends "playing now" when a track starts and a listen once it played for half its length or 4 minutes. Listens that
can't be sent right away are kept and sent later.

```sh
wv config set integrations.listenbrainz_token <token>   # from https://listenbrainz.org/settings/
wv config set integrations.listenbrainz_token ""        # stop scrobbling and delete the token
```

The token is kept in the system keyring (service `wv`), not in `config.toml`, and is never printed back. A token
typed into `config.toml` by hand moves to the keyring the next time the daemon checks it.

Every key above can be set with `wv config set KEY VALUE`, in `config.toml` (`wv config edit`), or in the TUI's
Settings view. A running daemon applies them right away.
