# Release archive

For Debian, Ubuntu, Fedora and everything else without a package. The archive holds one executable; there is nothing to
compile.

## 1. Install what wv needs

| System         | Command                                                                |
| -------------- | ---------------------------------------------------------------------- |
| Debian, Ubuntu | `sudo apt install mpv ffmpeg libsecret-1-0 libnotify-bin`              |
| Fedora         | `sudo dnf install mpv ffmpeg-free libsecret libnotify`                 |
| openSUSE       | `sudo zypper install mpv ffmpeg libsecret-1-0 libnotify-tools`         |
| macOS          | `brew install mpv ffmpeg` (or use the [Homebrew package](homebrew.md)) |

For downloads, let wv install its own up-to-date yt-dlp afterwards (`wv doctor --fix`): the one in Debian and Ubuntu is
often too old for YouTube.

## 2. Download and check

```sh
version=0.1.0
target=linux-x64             # or linux-arm64, darwin-arm64 (Apple silicon), darwin-x64 (Intel Mac)
base=https://github.com/dark1zinn/wv/releases/download/v$version

curl -LO "$base/wv-player-$version-$target.tar.gz"
curl -LO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS       # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
```

It has to say `wv-player-…: OK`. With [minisign](https://jedisct1.github.io/minisign/) you can also check that the list
of checksums comes from wv's author:

```sh
curl -LO "$base/SHA256SUMS.minisig"
minisign -Vm SHA256SUMS -P RWQNXwX3FLas3wGX1N977Qs0d0i1hvSBaozfgffK4sheSQKyDR1PIheI
```

## 3. Install

For you only:

```sh
tar -xzf "wv-player-$version-$target.tar.gz"
mkdir -p ~/.local/bin
install -m755 "wv-player-$version-$target/wv" ~/.local/bin/wv
wv doctor
```

If the shell doesn't find `wv`, `~/.local/bin` isn't on your `PATH` yet: add
`export PATH="$HOME/.local/bin:$PATH"` to `~/.profile` and log in again. For everyone on the machine, use
`sudo install -m755 … /usr/local/bin/wv` instead.

### macOS: "cannot be opened"

wv isn't registered with Apple, so macOS blocks it when the archive was downloaded with a browser. Allow it once:

```sh
xattr -d com.apple.quarantine ~/.local/bin/wv
```

Downloads with `curl` aren't blocked.

## 4. Completions (optional)

```sh
wv completions bash > ~/.local/share/bash-completion/completions/wv       # create the directory first
wv completions zsh > ~/.zfunc/_wv                                         # a directory on your fpath
wv completions fish > ~/.config/fish/completions/wv.fish
wv completions nu | save -f ~/.config/nushell/wv-completions.nu           # in nushell; keep this file name
```

`wv completions --help` says what to add to your shell's settings. Run it again after an update.

## Update

Do steps 2 and 3 with the new version, then `wv daemon restart`. New versions are on the
[releases page](https://github.com/dark1zinn/wv/releases).

## Remove

```sh
rm ~/.local/bin/wv
```

and the completion files, if you made them.
