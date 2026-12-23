# wv

**wv** (as in _wave_) is a music player for the terminal. It brings your Spotify and YouTube Music libraries together
with the files in `~/Music`, plays them through mpv, and keeps playing after you close the terminal.

- **One library:** playlists and likes from Spotify and YouTube Music next to your own files. Link two playlists and
  they play as one, or stay in sync.
- **Plays without an account:** songs stream from YouTube Music, usually about two seconds after you pick them.
- **Three ways to use it:** a full-screen interface with default, vim and helix keymaps, album art and a
  calm [Zen layout](docs/tui.md#zen); commands for
  everything (`wv play`, `wv next`, …); and a line-by-line mode for screen readers (`wv --plain`).
- **Fits in:** media keys, Discord, notifications, ListenBrainz, status bars, synced lyrics.
- **Downloads** into your library, properly tagged.

> wv is young: this is the first release line. Linux is supported; macOS builds are experimental.

## Install

The package is called **wv-player** (the command is `wv`):

```sh
# Arch (AUR; not there yet, see the guide)
paru -S wv-player-bin

# Homebrew
brew tap dark1zinn/wv https://github.com/dark1zinn/wv
brew install dark1zinn/wv/wv-player

# Nix
nix run github:dark1zinn/wv
```

Step by step, with updating and removing: [Arch](docs/install/arch.md), [Homebrew](docs/install/homebrew.md),
[Nix](docs/install/nix.md) (profile, flake input, NixOS, home-manager), [any other Linux or macOS](docs/install/archive.md),
[from source](docs/install/source.md). It needs `mpv` and `ffmpeg`; `yt-dlp` for downloads.

## Start

```sh
wv doctor                  # what's missing, and how to install it
wv play "artist song"      # from your files, else from YouTube Music
wv                         # the full-screen interface; ? shows the keys
```

If the icons look like boxes, your font isn't a Nerd Font: `wv config set ui.icons unicode`.

Add your accounts, if you like (you have to be logged in to them in your browser):

```sh
wv login spotify
wv login ytmusic
```

## Guides

- [The full-screen interface](docs/tui.md): keys, Zen, themes, layout, album art
- [Command line](docs/cli.md): every command, scripting, exit codes
- [Accounts, playlists and sync](docs/accounts.md): logins, linked playlists, Spotify as a source
- [Downloads](docs/downloads.md)
- [Integrations](docs/integrations/README.md): media keys, Discord, notifications, ListenBrainz, status bars
- [Configuration](docs/configuration.md): every setting
- [Accessibility](docs/accessibility.md)
- [Changelog](CHANGELOG.md)

## Please note

wv is for personal use with your own accounts. Some of it relies on unofficial interfaces: Spotify's web player,
YouTube streaming and downloads, and librespot. They go against those services' terms, can stop working without
notice, and in the worst case could get an account flagged. wv keeps its requests slow, stores logins in your system
keyring, and says so when something breaks. The official Spotify API is available as an alternative
(`wv login spotify --api`).

## Development

```sh
bun install                           # Bun 1.5.0 or newer; nix develop provides everything
git config core.hooksPath .githooks   # once per clone: scans staged files for personal data
bun dev doctor                        # run from source
bun check && bun lint && bun test
bun run build                         # dist/wv-<os>-<arch>
```

Decisions are recorded in [docs/adr](docs/adr), speed targets in [docs/performance.md](docs/performance.md), and
releasing in [docs/releasing.md](docs/releasing.md).

## License

Apache-2.0
