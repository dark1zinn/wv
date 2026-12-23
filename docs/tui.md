# The full-screen interface

`wv` without arguments opens it; `q` leaves the music playing, `Q` also stops the daemon. `?` lists the keys, and `:`
(or `Ctrl-P`) opens a palette with every action. Everything works from the keyboard; the mouse is optional.

For a screen reader, use `wv --plain` instead: [accessibility.md](accessibility.md).

## Zen

`Z` switches between the classic layout and Zen, which shows only what plays: the cover, the current lyrics and the
controls, on colours taken from the cover.

- **`←` opens the library** on the left. Pick something and it opens above a small player; `→` or `Esc` goes back.
- **`→` shows what plays next.** `Enter` plays a song; removing and moving songs works as in the Queue view.
- **`↑` and `↓`** change the volume. `Tab` walks through the controls and `Enter` presses one.
- **`l`** puts more lyrics beside the cover, and **`i`** shows where the song comes from.
- **`Esc`** closes whatever is on top.

With the vim and helix keymaps, `h` and `l` go left and right, `k` and `j` change the volume, and lyrics and details are
on their usual keys. `?` lists them. The keys, the palette and every view work as in the classic layout.

The controls and hints hide after four seconds without a key or the mouse.

`Z` switches for this session. To always start in Zen, run `wv ui zen` while wv is closed, or set **Interface** in
Settings, which also has Zen's colours, lyrics lines and hints. They are the `ui.zen` settings in
[configuration.md](configuration.md#full-screen-interface).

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

In the classic layout:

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

In Zen, click the words in the top corners to open the panels, the controls to press them, and the small player to go
back to the big one. The wheel over the player changes the volume.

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
