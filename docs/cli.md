# Command line

The CLI talks to a background daemon, which starts on first use and keeps playing after the terminal closes.

```sh
wv library scan            # index ~/Music (library.root in ~/.config/wv/config.toml)
wv play "artist song"      # local library first, else YouTube Music; ambiguous matches open a picker
wv play --album "name" --shuffle
wv play --source ytmusic "artist song"   # only search YouTube Music (or --source local)
wv search "query" [--type track,album,artist] [--source local|ytmusic]
wv pause | resume | toggle | next | prev | stop
wv seek +10 | -10 | 1:23 | 50%
wv volume up | down | 70 | +10 | -10
wv queue [add Q|rm N|mv A B|clear|undo|redo]
wv status [--json] [--format '{artist} — {title} [{position}/{duration}]']
wv lyrics [--follow]       # the current track's lyrics; --follow prints synced lines as they are sung
wv events [--format …]     # a line per change, for status bars
wv discord [on|off|status|private]
wv ui zen | classic        # switch the open full-screen interface, or what it opens in when none is open
wv daemon start | stop | restart | status | logs -f
wv config set ui.keymap vim   # wv edits config.toml in place, keeping comments; wv config get <key> | validate | edit
wv doctor [--fix]          # check dependencies; --fix installs managed yt-dlp/quickjs-ng
wv update-tools            # update managed yt-dlp/quickjs-ng (also checked weekly by the daemon)
```

Downloads, accounts and playlists have their own guides: [accounts.md](accounts.md) and
[downloads.md](downloads.md). `wv <command> --help` lists every option, and `wv completions <shell>` prints completions
for bash, zsh, fish and nu.

## For scripts

Every command accepts `--json`: one document on stdout, `{"v": 1, …}`; errors go to stderr. `--no-daemon` fails
instead of starting the daemon, `-q` prints less. Status bars have `wv events`: see [integrations](integrations/README.md).

| Exit code | Meaning                                                 |
| --------- | ------------------------------------------------------- |
| 0         | ok                                                      |
| 1         | error                                                   |
| 2         | wrong usage                                             |
| 3         | nothing found                                           |
| 4         | several matches (listed on stderr with `--json`)        |
| 5         | log in first                                            |
| 6         | the daemon isn't running or can't be reached            |
| 7         | a program is missing, e.g. mpv (`wv doctor` says which) |
| 8         | a service or the network failed                         |
