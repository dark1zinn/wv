# Homebrew (Linux and macOS)

## Install

```sh
brew tap dark1zinn/wv https://github.com/dark1zinn/wv
brew install dark1zinn/wv/wv-player
```

The first command is needed once, with the address: the package lives in wv's own repository, where Homebrew wouldn't
look by itself. Use the full name in the second one: it tells Homebrew that you trust this package. After that,
`wv-player` is enough.

This installs `mpv` and `ffmpeg` too, and completions for bash, zsh and fish. For downloads:

```sh
brew install yt-dlp node     # or let wv get its own: wv doctor --fix
```

Homebrew's own `wv` formula is a Microsoft Word converter; the two don't get in each other's way.

macOS support is experimental. If something doesn't work there, please
[open an issue](https://github.com/dark1zinn/wv/issues) with the output of `wv doctor`.

## Start at login (optional)

```sh
brew services start wv-player
```

Use this or `wv daemon install-service`, not both.

## Update

```sh
brew upgrade wv-player
wv daemon restart            # or: brew services restart wv-player
```

## Remove

```sh
brew services stop wv-player # if you started it
brew uninstall wv-player
brew untap dark1zinn/wv
```
