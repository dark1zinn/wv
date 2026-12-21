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

Songs that aren't in your library stream from YouTube Music without an account. Local files always win when
`sources.order` lists `local` first (the default). Tracks without a file are matched on YouTube Music; matches
below 0.72 confidence still play but `wv status` marks them as uncertain.

Every command accepts `--json` for scripting. Exit codes: 0 ok, 1 error, 2 usage, 3 not found,
4 ambiguous, 5 auth required, 6 daemon unavailable, 7 dependency missing, 8 provider/network error.

## Development

```sh
bun install
bun dev doctor          # run from source
bun check && bun lint && bun test
bun run build           # dist/wv-<platform>-<arch>
```

## License

Apache-2.0
