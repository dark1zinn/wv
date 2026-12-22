# wv

**wv** (as in _wave_) is a terminal music player. It takes metadata from Spotify and/or YouTube Music, plays audio
through mpv, keeps a local library in `~/Music`, and keeps playing in the background.

> Status: early development. See `wv doctor` for what your system needs.

## Requirements

- Linux (macOS later)
- [Bun](https://bun.com) 1.5.0 or newer to build
- `mpv` and `ffmpeg`/`ffprobe`
- `yt-dlp`: for downloads, YouTube Premium quality, and streams YouTube doesn't hand out directly. It needs a
  JavaScript runtime: Node.js 22+ if installed, otherwise wv downloads quickjs-ng on first use. Deno is never used.
  `wv doctor --fix` installs a managed yt-dlp (and quickjs-ng) into `~/.local/share/wv/bin`.

With Nix, `nix develop` (or direnv) provides all of them.

## Usage

The CLI talks to a background daemon, which starts on first use and keeps playing after the terminal closes.

```sh
wv library scan            # index ~/Music (library.root in ~/.config/wv/config.toml)
wv play "artist song"      # local library first, else YouTube Music; ambiguous matches open a picker
wv play --album "name" --shuffle
wv play --source ytmusic "artist song"   # only search YouTube Music (or --source local)
wv search "query" [--type track,album,artist] [--source local|ytmusic]
wv pause | resume | toggle | next | prev | stop
wv seek +10 | -10 | 1:23 | 50%
wv volume up | down | 70 | +10 | -10
wv queue [add Q|rm N|mv A B|clear|undo|redo]
wv status [--json] [--format '{artist} — {title} [{position}/{duration}]']
wv lyrics [--follow]       # the current track's lyrics; --follow prints synced lines as they are sung
wv events [--format …]     # a line per change, for status bars
wv discord [on|off|status|private]
wv daemon start | stop | restart | status | logs -f
wv config set ui.keymap vim   # wv edits config.toml in place, keeping comments; wv config get <key> | validate | edit
wv doctor [--fix]          # check dependencies; --fix installs managed yt-dlp/quickjs-ng
wv update-tools            # update managed yt-dlp/quickjs-ng (also checked weekly by the daemon)
```

### Terminal UI

`wv` without arguments opens the TUI; quitting it leaves the music playing. `?` lists the keys. Pick a vim or helix
keymap with `ui.keymap`.

Album art is drawn with the best method the terminal supports, detected at start:

| Terminal             | Outside tmux         | In tmux                    |
| -------------------- | -------------------- | -------------------------- |
| kitty, Ghostty       | kitty graphics       | kitty graphics (tmux 3.3+) |
| WezTerm, iTerm2      | iTerm2 images        | half blocks                |
| foot and other sixel | sixel                | half blocks                |
| other truecolor      | half blocks (`▀`)    | half blocks                |
| no truecolor         | the album's initials | the album's initials       |

In tmux, wv turns on `allow-passthrough` for its own pane. Set it for good, and let wv recognise the terminal after
re-attaching from another one, with this in `~/.tmux.conf`:

```tmux
set -g allow-passthrough on
set -ga update-environment 'KITTY_WINDOW_ID TERM_PROGRAM'
```

`ui.images.protocol` (`auto`, `kitty`, `sixel`, `iterm`, `halfblock`, `none`) overrides the detection,
`ui.images.tmux_passthrough = "off"` keeps wv from touching tmux, and `ui.show_art = false` hides art. `wv doctor`
shows what was detected. Results per terminal: [docs/terminal-matrix.md](docs/terminal-matrix.md).

### Accounts

```sh
wv login spotify                     # web player session: import sp_dc from your browser (log in to open.spotify.com there first)
wv login spotify --api               # official Web API: OAuth with your own Client ID (Premium)
wv login ytmusic                     # import YouTube Music cookies from your browser (--browser helium|chrome|firefox|…)
wv login ytmusic --method paste      # or browser | import; pasted values are read hidden, never from argv
wv accounts                          # login state, roles, last sync
wv sync                              # pull playlists and likes now, then sync linked groups (also every sync.interval)
wv sync --dry-run [--playlist name]  # show what group syncs would write
wv sync undo                         # revert the last sync/like run
wv sync issues                       # tracks that couldn't be matched or written
wv sync resolve ID skip | retry | link EXTERNAL_ID
wv playlist                          # list groups and playlists (S = Spotify, Y = YouTube Music)
wv playlist "name" [--shuffle | --queue | --tracks]   # a playlist or a linked group
wv playlist link "a" "b" [--mode view|mirror|push:spotify|push:ytmusic] [--yes]
wv playlist link                     # suggest pairs with the same name
wv playlist unlink "name"
wv playlist create "name" --on spotify|ytmusic
wv like ["query"] / wv unlike ["query"]   # on every service in likes.write_to (no query: the playing track)
wv link "track a" "track b"          # same song: merge b into a (queries or track ids)
wv link "track" --service ytmusic --id VIDEO_ID   # pin the right match; wv unlink "track" --service ytmusic splits it
wv library liked [--source spotify|ytmusic] [--play [--shuffle]]
wv logout spotify | spotify-web | spotify-api | ytmusic
wv update-manifests                  # signed spotify-web manifest update (secrets and query hashes)
```

For `--api`, create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) with the
redirect URI `http://127.0.0.1:8000/callback`, then set `providers.spotify_api.enabled = true` and
`providers.spotify_api.client_id` in the config. The Spotify login has to be renewed every 6 months; `wv accounts`
warns from day 165. Logins live in the OS keyring (a 0600 file when there is none).

`spotify-web` uses Spotify's private web-player API with your session cookie, which goes against Spotify's terms
and can break without notice. Playlists and likes from Spotify still play through YouTube Music (or local files).

Linked playlists are one group: `view` only plays them together, `mirror` keeps both in sync both ways, `push`
copies one service onto the other. The first mirror/push sync shows its plan and waits for your approval
(`wv playlist link` asks; otherwise `wv sync --playlist "name" --confirm`).

Songs that aren't in your library stream from YouTube Music without an account. Local files always win when
`sources.order` lists `local` first (the default). Tracks without a file are matched on YouTube Music; matches
below 0.72 confidence still play but `wv status` marks them as uncertain. Spotify can be the source too (below).

Every command accepts `--json` for scripting. Exit codes: 0 ok, 1 error, 2 usage, 3 not found,
4 ambiguous, 5 auth required, 6 daemon unavailable, 7 dependency missing, 8 provider/network error.

### Spotify as a source

Tracks linked to Spotify can play through Spotify instead of YouTube Music. wv never gets the audio: it
remote-controls a Spotify device through the official Web API, so it needs the `--api` login and **Spotify
Premium** (Spotify refuses playback control on free accounts). It is off by default.

```sh
wv login spotify --api                         # once: the Web API login (see above)
wv config set sources.spotify.enabled true     # play from Spotify (also in the TUI's Settings)
wv devices                                     # devices Spotify knows, the one wv plays on, and what's wrong if it can't
wv config set sources.spotify.device "Kitchen" # a fixed device; empty = the active one, else the first that can
wv config set sources.spotify.engine librespot # or spotify-connect (default)
wv login spotify --librespot                   # log librespot in (once)
```

Two engines play it:

- `spotify-connect` (default): one of your own Spotify apps or speakers plays, and has to be running. wv starts,
  pauses and seeks it like a remote. The device keeps its own volume: wv shows it and changes it only when you do.
- `librespot`: wv runs [librespot](https://github.com/librespot-org/librespot) as a private device named `wv`, so the
  audio comes out of this machine without a Spotify app. librespot is an **unofficial** client that goes against
  Spotify's terms and breaks when Spotify changes its backend. wv doesn't download it: install it yourself (0.8 or
  newer, e.g. from your distribution); `wv doctor` checks it.

The order comes from `sources.order`: local files first, then Spotify, then YouTube Music. When Spotify is on and
not listed there, it goes right before `ytmusic`. Tracks Spotify can't play (no Spotify link, not in your region)
play from YouTube Music, and so does everything while Spotify can't play at all (no device online, not Premium,
login expired): wv tries Spotify again a little later. The now-playing bar and `wv status` show which engine plays.

mpv features don't apply to Spotify tracks: no equalizer, no `playback.normalize`, no codec or bitrate shown, and no
gapless change between a Spotify track and one from another source.

### Downloads

```sh
wv download "artist song"            # same matching as wv play (--track | --album | --artist, --source local|ytmusic)
wv download --playlist "name"        # a playlist or a linked group
wv download --liked [--service spotify|ytmusic]
wv download --current [--format opus|m4a|mp3]
wv downloads [--status queued,failed] [--limit N]   # jobs, progress and counts
wv downloads --follow                # watch until the queue is empty; Ctrl-C only stops watching
wv downloads cancel ID… | --all
wv downloads retry ID… | --failed
```

The daemon downloads in the background from YouTube Music (`downloads.concurrency` at a time, default 2), tags the
files with the catalog's metadata, cover art and lyrics, and moves them into `library.root` (default `~/Music`) at
`library.template`, by default `{album_artist}/{album} ({year})/{track:02} - {title}`. The format is
`library.format` (`opus` by default) unless `--format` says otherwise. Tracks that already have a local file are
skipped.

### Integrations

The daemon answers media keys and desktop widgets (MPRIS, Linux), shows Discord Rich Presence and a notification per
track, and can scrobble to ListenBrainz. `wv events` feeds status bars, with ready-made examples for Waybar, Polybar,
tmux and SketchyBar. Setup and config keys: [docs/integrations](docs/integrations/README.md).

## Development

```sh
bun install
git config core.hooksPath .githooks   # once per clone: pre-commit redaction scan of staged files
bun dev doctor          # run from source
bun check && bun lint && bun test
bun run build           # dist/wv-<platform>-<arch>
bun install --cpu='*' --os='*' && bun run build --target linux-arm64,darwin-arm64   # cross builds
```

## License

Apache-2.0
