# Installing wv

The package is called **wv-player**; the command it installs is `wv`. (Other packages called `wv` are a Microsoft Word
converter.)

| You have                              | Guide                                 | Updates come with        |
| ------------------------------------- | ------------------------------------- | ------------------------ |
| Arch Linux, or a system based on it   | [Arch (AUR)](arch.md)                 | your AUR helper          |
| Homebrew, on Linux or macOS           | [Homebrew](homebrew.md)               | `brew upgrade`           |
| Nix, NixOS or home-manager            | [Nix](nix.md): try it, profile, flake | `nix flake update`       |
| Debian, Ubuntu, Fedora, anything else | [Release archive](archive.md)         | downloading the next one |
| A checkout of the code                | [From source](source.md)              | `git pull`               |

Afterwards, on any system:

```sh
wv doctor        # what's missing, and how to install it
wv               # the full-screen interface
```

## What wv needs

- **Linux** on x64 or arm64, with glibc (not Alpine or other musl systems). Or **macOS 13** or newer, on Apple silicon
  or Intel. macOS is experimental: it is built and tested automatically, but nobody has tried it by hand yet.
- **`mpv` and `ffmpeg`.** The Arch, Homebrew and Nix packages bring them.

Optional:

| Program         | For                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `yt-dlp`        | Downloads, and songs YouTube doesn't hand out directly. `wv doctor --fix` can install one for wv |
| `node` 22 or up | yt-dlp needs a JavaScript runtime; without Node.js, wv downloads a small one when it's needed    |
| `libsecret`     | Linux: keeps logins in the system keyring. Without it they go to a file only you can read        |
| `notify-send`   | Linux: a notification per track (package `libnotify` or `libnotify-bin`)                         |
| `librespot`     | Playing Spotify on this machine (needs Spotify Premium)                                          |

## Starting with your session

wv starts its daemon when it needs it, so this is optional. With the daemon running from login, media keys and Discord
work before you open wv: [Start at login](service.md).

## Uninstalling

1. Log out of your accounts with `wv logout <service>` for each one in `wv accounts`: that removes the logins from the
   keyring. If wv starts at login, run `wv daemon install-service --uninstall`.
2. Remove the program; each guide says how.
3. Remove wv's own files, if you want to. Your music stays where it is.
   - Linux: `~/.config/wv`, `~/.local/share/wv`, `~/.cache/wv`, `~/.local/state/wv`
   - macOS: `~/Library/Application Support/wv`, `~/Library/Caches/wv`, `~/Library/Logs/wv`
