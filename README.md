# wv

**wv** (as in _wave_) is a terminal music player. It takes metadata from Spotify and/or YouTube Music, plays audio
through mpv, keeps a local library in `~/Music`, and keeps playing in the background.

> Status: early development. See `wv doctor` for what your system needs.

## Requirements

- Linux (macOS later)
- [Bun](https://bun.com) 1.5.0 or newer to build
- `mpv`, `ffmpeg`/`ffprobe`, `yt-dlp`, and Node.js 22+ (yt-dlp's JavaScript runtime; Deno is never used)

With Nix, `nix develop` (or direnv) provides all of them.

## Development

```sh
bun install
bun dev doctor          # run from source
bun check && bun lint && bun test
bun run build           # dist/wv-<platform>-<arch>
```

## License

Apache-2.0
