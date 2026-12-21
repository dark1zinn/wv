# wv

**wv** (as in _wave_) is a terminal music player. It takes metadata from Spotify and/or YouTube Music, plays audio
through mpv, keeps a local library in `~/Music`, and keeps playing in the background.

> Status: early development. See `wv doctor` for what your system needs.

## Requirements

- Linux (macOS later)
- [Bun](https://bun.com) 1.5.0 or newer to build
- `mpv` and `ffmpeg`/`ffprobe`
- `yt-dlp` and a JavaScript runtime for it: Node.js 22+ if installed, otherwise wv downloads quickjs-ng on first
  use. Deno is never used. `wv doctor --fix` installs a managed yt-dlp (and quickjs-ng) into `~/.local/share/wv/bin`.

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
wv daemon start | stop | restart | status | logs -f
wv doctor [--fix]          # check dependencies; --fix installs managed yt-dlp/quickjs-ng
wv update-tools            # update managed yt-dlp/quickjs-ng (also checked weekly by the daemon)
```

### Accounts

```sh
wv login spotify                     # web player session: import sp_dc from your browser (log in to open.spotify.com there first)
wv login spotify --api               # official Web API: OAuth with your own Client ID (Premium)
wv login ytmusic                     # import YouTube Music cookies from your browser (--browser helium|chrome|firefox|…)
wv login ytmusic --method paste      # or browser | import; pasted values are read hidden, never from argv
wv accounts                          # login state, roles, last sync
wv sync                              # pull playlists and likes now (the daemon also does every sync.interval)
wv playlist                          # list playlists (S = Spotify, Y = YouTube Music)
wv playlist "name" [--shuffle | --queue | --tracks]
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

Songs that aren't in your library stream from YouTube Music without an account. Local files always win when
`sources.order` lists `local` first (the default). Tracks without a file are matched on YouTube Music; matches
below 0.72 confidence still play but `wv status` marks them as uncertain.

Every command accepts `--json` for scripting. Exit codes: 0 ok, 1 error, 2 usage, 3 not found,
4 ambiguous, 5 auth required, 6 daemon unavailable, 7 dependency missing, 8 provider/network error.

## Development

```sh
bun install
git config core.hooksPath .githooks   # once per clone: pre-commit redaction scan of staged files
bun dev doctor          # run from source
bun check && bun lint && bun test
bun run build           # dist/wv-<platform>-<arch>
```

## License

Apache-2.0
