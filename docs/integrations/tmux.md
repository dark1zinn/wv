# tmux

tmux polls: `#(…)` runs a command every `status-interval` seconds and shows its output, so use `wv status --format`,
which prints one line and exits.

```tmux
set -g status-interval 5
set -g status-right-length 80
set -g status-right '#(wv --no-daemon status --format "{icon} {artist} — {title} {position}/{duration}" 2>/dev/null) %H:%M'
```

- `--no-daemon` matters here: without it every refresh would start the daemon again after you stopped it. With it,
  `wv status` exits with status 6 and prints nothing on stdout when the daemon isn't running; `2>/dev/null` hides the
  message.
- While the daemon runs but nothing plays, the template still prints its literal parts (`—` and `0:00/`). For a
  segment that disappears instead, use a script that skips stopped states:

  ```sh
  #!/bin/sh
  # ~/.local/bin/wv-tmux
  line=$(wv --no-daemon status --format '{status}|{icon} {artist} — {title}' 2>/dev/null) || exit 0
  [ "${line%%|*}" = stopped ] || printf '%s\n' "${line#*|}"
  ```

  and `set -g status-right '#(wv-tmux) %H:%M'`.
