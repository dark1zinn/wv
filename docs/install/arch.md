# Arch Linux (AUR)

The package is [`wv-player-bin`](https://aur.archlinux.org/packages/wv-player-bin), for x86_64 and aarch64.

## Install

> **Not in the AUR yet.** Until it is, build the same package from this repository:
>
> ```sh
> sudo pacman -S --needed base-devel git
> git clone https://github.com/dark1zinn/wv.git
> cd wv/packaging/aur
> makepkg -si
> ```
>
> To update, run `git pull` and `makepkg -si` there again.

With an AUR helper:

```sh
paru -S wv-player-bin        # or: yay -S wv-player-bin
```

Without one:

```sh
sudo pacman -S --needed base-devel git
git clone https://aur.archlinux.org/wv-player-bin.git
cd wv-player-bin
less PKGBUILD                # AUR packages are made by users: read it first
makepkg -si
```

This installs `mpv` and `ffmpeg` too, and completions for bash, zsh and fish. Worth adding:

```sh
sudo pacman -S --asdeps --needed yt-dlp nodejs libsecret libnotify
```

## Start at login (optional)

The package brings a systemd unit:

```sh
systemctl --user enable --now wv
```

## Update

Your AUR helper updates it with everything else (`paru`). By hand: `git pull` in the clone, then `makepkg -si`.
Afterwards run `wv daemon restart`, or `systemctl --user restart wv` if you enabled the unit.

## Remove

```sh
systemctl --user disable --now wv      # if you enabled it
sudo pacman -Rs wv-player-bin
```
