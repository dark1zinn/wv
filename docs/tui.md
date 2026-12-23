# The full-screen interface

`wv` without arguments opens it; `q` leaves the music playing, `Q` also stops the daemon. `?` lists the keys, and `:`
(or `Ctrl-P`) opens a palette with every action. Everything works from the keyboard; the mouse is optional.

For a screen reader, use `wv --plain` instead: [accessibility.md](accessibility.md).

## Keymaps

`ui.keymap` picks `default`, `vim` or `helix`. Change single keys in `~/.config/wv/keymaps/<keymap>.toml`:

```toml
unbind = ["F3"]         # drop keys (a prefix drops its whole group)
[normal]
"C-n" = "down"
"g l" = "view:liked"
```

`wv config validate` checks these files and names the mistakes.

## Mouse

| Where                            | What it does                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------ |
| Volume, bottom right             | Wheel: louder or quieter · click or drag the bars: set it · click the rest: mute     |
| Progress bar                     | Click or drag: seek · wheel: 5 s forward (up) or back (down)                         |
| The rest of the now-playing bar  | Click ▶ to play or pause, the title to open the queue, or ♥, shuffle and repeat      |
| Lists                            | Click: select · double-click: play or open · wheel: move · drag the scrollbar        |
| Lyrics                           | Click a synced line to play from there · double-click the info pane to open the view |
| Settings                         | Click the arrows beside a value to change it                                         |
| Spotify, YT Music, Discord (top) | Click: open Accounts                                                                 |
| Messages (top right)             | Click: dismiss, or do what the message offers                                        |
| Help, palette, key hints         | Wheel: scroll · click a key hint to press it · click beside help or palette to close |

While wv takes the mouse, most terminals still select text with `Shift` held. `ui.mouse = false` turns the mouse off.

## Look

- **Icons:** `ui.icons = "nerd"` (the default) needs a [Nerd Font](https://www.nerdfonts.com). If you see boxes or
  question marks, use `unicode`, or `ascii` for the simplest terminals.
- **Themes:** `auto` follows the terminal's light or dark background. The built-in ones are `wave`, `wave-light`,
  `gruvbox-dark`, `gruvbox-light`, `high-contrast` and `mono`. Your own go to `~/.config/wv/themes/<name>.toml`: a
  `base` theme and the colours to change.

  ```toml
  base = "wave"
  accent = "#ffb454"
  ```

- **Layout:** `ui.layout` is `auto` (follows the window), `compact` or `wide`. The smallest window is 30×10.

## Album art

Album art is drawn with the best method the terminal supports, detected at start:

| Terminal             | Outside tmux         | In tmux                    |
| -------------------- | -------------------- | -------------------------- |
| kitty, Ghostty       | kitty graphics       | kitty graphics (tmux 3.3+) |
| WezTerm, iTerm2      | iTerm2 images        | half blocks                |
| foot and other sixel | sixel                | half blocks                |
| other truecolor      | half blocks (`▀`)    | half blocks                |
| no truecolor         | the album's initials | the album's initials       |

In tmux, wv turns on `allow-passthrough` for its own pane. Set it for good, and let wv recognise the terminal after
re-attaching from another one, with this in `~/.tmux.conf`:

```tmux
set -g allow-passthrough on
set -ga update-environment 'KITTY_WINDOW_ID TERM_PROGRAM'
```

`ui.images.protocol` (`auto`, `kitty`, `sixel`, `iterm`, `halfblock`, `none`) overrides the detection,
`ui.images.tmux_passthrough = "off"` keeps wv from touching tmux, and `ui.show_art = false` hides art. `wv doctor`
shows what was detected. Results per terminal: [terminal-matrix.md](terminal-matrix.md).
