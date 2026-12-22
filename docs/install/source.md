# From source

Needs git, [Bun](https://bun.com) 1.5.0 or newer, and `mpv` and `ffmpeg` to run.

## Install

```sh
git clone https://github.com/dark1zinn/wv.git
cd wv
git checkout v0.1.0                          # a release; leave this out for the newest code
bun install --frozen-lockfile
bun run build                                # dist/wv-linux-x64, or your system's name
mkdir -p ~/.local/bin
install -m755 dist/wv-linux-x64 ~/.local/bin/wv
wv doctor
```

To run it without building: `bun dev`, or `bun dev <command>`.

With Nix, `nix develop` gives you a shell with everything in it. An executable built with Nix's Bun only runs on
machines with the same Nix store; use Bun's own download to build one for elsewhere.

For another system: `bun install --cpu='*' --os='*'` once, then `bun run build --target linux-arm64` (or `linux-x64`,
`darwin-arm64`, `darwin-x64`).

## Update

```sh
git fetch --tags && git checkout v<new version>
bun install --frozen-lockfile && bun run build
install -m755 dist/wv-linux-x64 ~/.local/bin/wv
wv daemon restart
```

## Remove

Delete `~/.local/bin/wv` and the clone.
