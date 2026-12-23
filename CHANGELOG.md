# Changelog

All notable changes to wv are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.3] - 2026-12-23

### Added

- **Zen**, a second layout for the full-screen interface: the cover, the lyrics and the controls of the playing song,
  on colours taken from the cover. `←` opens the library, `→` shows what plays next. `Z` switches, `wv ui zen` does it
  from the command line, and `docs/tui.md` explains the rest.
- Much more of the full-screen interface takes the mouse: the wheel over the volume or the progress bar, a click on the
  heart, shuffle, repeat, a lyrics line or a message, and more. `docs/tui.md` lists it all.

### Changed

- Commands refuse options and extra words they don't know. Before, `wv sync --dry-rnu` ignored the typo and synced.

### Fixed

- Turning the volume up while muted unmutes. Before, it stayed silent.
- A mistyped or incomplete command points to its own help, such as `wv config --help`, instead of always `wv --help`.
- The help of subcommands shows the full command to type, such as `wv config get`.

## [0.1.2] - 2026-12-22

### Changed

- `wv login` finds every browser based on Chromium or Firefox, not only those it knows by name.
- After an update, the daemon restarts into the new version by itself as soon as no music plays. Until then `wv` says
  that the old version is still running.

### Fixed

- After updating to 0.1.1 the 0.1.0 daemon kept running, so logging in still looked for Helium only.
- A login made in Firefox, Zen or another browser based on Firefox wasn't found while that browser was still open.
- `wv daemon status`, `stop` and `restart` failed when the running daemon was too old for the installed `wv`.

## [0.1.1] - 2026-12-22

### Added

- Themes `gruvbox-dark` and `gruvbox-light`.
- Songs from YouTube that keep failing to load are reported as such, with what usually helps (`wv update-tools`), and
  marked in the TUI's title bar until they load again. Playback stops at the current song then, instead of skipping
  through the whole queue.

### Changed

- `wv login` and the TUI's Accounts view read a login from your default browser. When it has none, or wv can't use it,
  they list the browsers found and let you choose.

### Fixed

- `wv login` preferred the Helium browser wherever it was installed, whatever browser you use.
- Browsers installed with Snap or Flatpak, and Firefox profiles in `~/.config`, are found.

### Security

- The daemon refuses connections from other users even if its socket's permissions are loosened.

## [0.1.0] - 2026-12-22

The first release.

### Added

- Playback through mpv from a background daemon that keeps playing after the terminal closes. The `wv` command starts
  it on first use; `wv daemon install-service` starts it at login with systemd or launchd.
- A full-screen terminal interface (`wv` without arguments) with vim and helix keymaps, themes, album art (kitty
  graphics, sixel, iTerm2 images or half blocks, also inside tmux) and a line-by-line `--plain` mode for screen
  readers.
- A command line for everything: play, pause, skip, seek, volume, queue, search, lyrics, status, with `--json` output
  and fixed exit codes for scripts.
- A local library from `~/Music`, searched first.
- Streaming from YouTube Music without an account.
- Spotify and YouTube Music accounts: playlists and likes from both, linked playlists that play together, mirror or
  push one service onto the other, and `wv sync` with dry runs and undo. Logins live in the system keyring.
- Spotify as a source with Spotify Premium: wv remote-controls one of your Spotify devices, or plays on this machine
  through librespot.
- Downloads from YouTube Music into the library, tagged with the catalog's metadata, cover art and lyrics.
- Synced lyrics, media keys and desktop widgets (MPRIS), Discord Rich Presence, a notification per track,
  ListenBrainz scrobbling, and `wv events` for status bars (Waybar, Polybar, tmux, SketchyBar).
- `wv doctor` checks what the system needs; `wv doctor --fix` installs a managed yt-dlp.
- Shell completions for bash, zsh, fish and nushell.
- Release builds for Linux (x64, arm64) and, experimentally, macOS (Apple silicon, Intel); packages for Arch (AUR),
  Homebrew and Nix.

[Unreleased]: https://github.com/dark1zinn/wv/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/dark1zinn/wv/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/dark1zinn/wv/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/dark1zinn/wv/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dark1zinn/wv/releases/tag/v0.1.0
