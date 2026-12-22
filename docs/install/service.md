# Start at login

Optional: wv starts its daemon by itself when a command needs it. Started at login, media keys, desktop widgets and
Discord work before you open wv, and a crashed daemon comes back.

| Installed with | Command                                             |
| -------------- | --------------------------------------------------- |
| Arch (AUR)     | `systemctl --user enable --now wv`                  |
| Homebrew       | `brew services start wv-player`                     |
| NixOS          | `systemd.user.services.wv`, see [Nix](nix.md#nixos) |
| home-manager   | see [Nix](nix.md#home-manager)                      |
| anything else  | `wv daemon install-service`                         |

## What `wv daemon install-service` does

- **Linux:** writes `~/.config/systemd/user/wv.service` and enables it. If a package already brought that unit, it
  enables the package's.
- **macOS:** writes `~/Library/LaunchAgents/dev.wv.daemon.plist` and loads it.

A daemon that is running hands over; the queue and position are kept. The service remembers your `PATH`, so that mpv and
yt-dlp are found: run the command again if you move them.

`wv daemon stop` really stops it, until the next login or `systemctl --user start wv`.

Logs: `wv daemon logs`, and on Linux `journalctl --user -u wv` for crashes.

`wv daemon install-service --uninstall` stops the daemon and removes the service.
