# Installing wv

The package is called **wv-player** everywhere; the command it installs is `wv`. (Other `wv` packages on Arch,
Homebrew and Nix are a Microsoft Word converter.)

## Requirements

- Linux on x64 or arm64 with glibc, or macOS 13 or newer on Apple silicon or Intel. **macOS support is experimental:**
  it is built and smoke-tested automatically, but nobody has tested it by hand yet.
- `mpv` and `ffmpeg` (with `ffprobe`).
- Optional:
  - `yt-dlp`, for downloads and for streams YouTube doesn't hand out directly. It needs a JavaScript runtime: Node.js
    22 or newer when installed, otherwise wv downloads quickjs-ng the first time. `wv doctor --fix` installs a
    managed yt-dlp into `~/.local/share/wv/bin` if you'd rather not install it yourself.
  - `libsecret` (Linux), to keep logins in the system keyring. Without it they go to a file only you can read.
  - `notify-send` (libnotify, Linux), for a notification per track.
  - `librespot`, to play Spotify tracks on this machine (Spotify Premium).

`wv doctor` checks all of these and says how to install what is missing.

## Arch Linux (AUR)

```sh
paru -S wv-player-bin      # or yay -S wv-player-bin
```

Without an AUR helper:

```sh
git clone https://aur.archlinux.org/wv-player-bin.git
cd wv-player-bin
makepkg -si
```

The package installs the systemd user unit and completions for bash, zsh and fish.

## Homebrew (macOS and Linux)

```sh
brew install dark1zinn/wv/wv-player
```

Start the daemon at login with `brew services start wv-player`, or with `wv daemon install-service` (below); use one
of the two, not both.

## Nix

```sh
nix run github:dark1zinn/wv -- doctor        # try it
nix profile install github:dark1zinn/wv      # install
```

As a flake input, the package is `inputs.wv.packages.${system}.default`. It is built from source and finds mpv,
ffmpeg, yt-dlp, Node.js and libsecret on its own. On NixOS, to start the daemon at login:

```nix
systemd.packages = [ inputs.wv.packages.${pkgs.system}.default ];
systemd.user.services.wv.wantedBy = [ "default.target" ];
```

## Release archive (any Linux or macOS)

Download `wv-player-<version>-<os>-<arch>.tar.gz` for your system and `SHA256SUMS` with its `SHA256SUMS.minisig` from
the [releases page](https://github.com/dark1zinn/wv/releases), then check them:

```sh
sha256sum -c --ignore-missing SHA256SUMS      # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
minisign -Vm SHA256SUMS -P RWQNXwX3FLas3wGX1N977Qs0d0i1hvSBaozfgffK4sheSQKyDR1PIheI
```

The minisign key is also in [packaging/minisign.pub](../packaging/minisign.pub). Unpack and put `wv` on your `PATH`:

```sh
tar -xzf wv-player-<version>-linux-x64.tar.gz
install -Dm755 wv-player-<version>-linux-x64/wv ~/.local/bin/wv
```

The archive also holds shell completions in `completions/`:

| Shell   | File                | Copy it to                                                                     |
| ------- | ------------------- | ------------------------------------------------------------------------------ |
| bash    | `wv.bash`           | `~/.local/share/bash-completion/completions/wv`                                |
| zsh     | `_wv`               | a directory on your `fpath`                                                    |
| fish    | `wv.fish`           | `~/.config/fish/completions/wv.fish`                                           |
| nushell | `wv-completions.nu` | anywhere, then `use <path>/wv-completions.nu *` in `config.nu` (keep the name) |

`wv completions <shell>` prints the same scripts.

### macOS: Gatekeeper

The macOS executables are signed ad hoc, not notarized by Apple. When the archive was downloaded with a browser,
macOS refuses to start `wv` ("cannot be opened because the developer cannot be verified"). Remove the quarantine flag
once:

```sh
xattr -d com.apple.quarantine ~/.local/bin/wv
```

Archives downloaded with `curl` and installs through Homebrew don't get the flag.

## From source

Needs [Bun](https://bun.com) 1.5.0 or newer.

```sh
git clone https://github.com/dark1zinn/wv.git && cd wv
bun install --frozen-lockfile
bun run build                       # dist/wv-<os>-<arch>
install -Dm755 dist/wv-linux-x64 ~/.local/bin/wv
```

A binary built with Nix's Bun only runs on the machine that built it; use an upstream Bun to build one for elsewhere.

## Starting the daemon at login

`wv` starts its daemon when a command needs it, so this is optional. To have it running from login (media keys and
Discord work before you open wv):

```sh
wv daemon install-service
```

- Linux: writes `~/.config/systemd/user/wv.service` and enables it (`systemctl --user enable --now wv`). When a
  package already installed the unit, wv enables that one instead. Logs: `wv daemon logs`, and
  `journalctl --user -u wv` for crashes.
- macOS: writes `~/Library/LaunchAgents/dev.wv.daemon.plist` and loads it with `launchctl`.

A daemon that is already running hands over to the service; the queue and position are kept. The service restarts
the daemon when it crashes, but `wv daemon stop` stops it for good until the next login (or
`systemctl --user start wv`). The unit remembers your `PATH` from when you ran the command, so that mpv and yt-dlp
from Nix, Homebrew or `~/.local/bin` are found; run it again after moving them.

`wv daemon install-service --uninstall` stops the daemon and removes the service again.

## Uninstalling

1. `wv daemon install-service --uninstall` if you set up the service, and `wv logout <service>` for each account in
   `wv accounts`, which removes the logins from the keyring.
2. Remove the program: `pacman -R wv-player-bin`, `brew uninstall wv-player`, `nix profile remove wv-player`, or
   delete the `wv` executable and completion files you copied.
3. Remove wv's data, if you want to:
   - Linux: `~/.config/wv`, `~/.local/share/wv`, `~/.cache/wv`, `~/.local/state/wv`
   - macOS: `~/Library/Application Support/wv`, `~/Library/Caches/wv`, `~/Library/Logs/wv`

Your music in `~/Music` stays where it is.
