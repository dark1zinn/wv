# Terminal image matrix

Album art checked by eye in real terminals (PLAN §18.5). Repeat before each release and update the table.

**What to check** in each terminal, outside tmux and in tmux with `allow-passthrough` on and off:

1. Art shows in the right pane, whole and in place.
2. A toast (like a track with `L`) covers part of it; when the toast goes, the art is whole again.
3. In tmux: split the pane, resize it, enter and leave copy mode, switch to another window and back. Art stays inside
   wv's pane and nothing is left in the other window.
4. `Ctrl-L` redraws the screen with the art.
5. After `q`, no art is left on the screen.

Half blocks can pass for an image at a glance: record what wv writes (`script -c wv out.raw`) and look for `ESC _G` and
U+10EEEE (kitty), `1337;File` (iTerm2), `ESC P … q` (sixel) or `▀`. Run wv from the project's dev shell, so it uses the
pinned Bun.

## Results

Linux (Wayland, wlroots headless), Bun 1.5.0, 2026-12-21, `ui.images.protocol = "auto"`.

| Terminal               | Outside tmux       | tmux 3.6a, passthrough on | tmux 3.6a, passthrough off (wv turns it on) |
| ---------------------- | ------------------ | ------------------------- | ------------------------------------------- |
| kitty 0.51.1           | ✓ kitty graphics   | ✓ kitty graphics          | ✓ kitty graphics                            |
| Ghostty 1.4.0          | ✓ kitty graphics   | ✓ kitty graphics          | ✓ kitty graphics                            |
| WezTerm (2026-12-10)   | ✓ iTerm2 images    | ✓ half blocks             | ✓ half blocks                               |
| foot 1.28.0            | ✓ sixel            | ✓ half blocks             | ✓ half blocks                               |
| Alacritty 0.17.0       | ✓ half blocks      | ✓ half blocks             | ✓ half blocks                               |
| iTerm2                 | not tested (macOS) | not tested                | not tested                                  |
| any, over `ssh` + tmux | not tested         | not tested                | not tested                                  |

Copy mode and pane resizing (step 3) were checked in kitty and Ghostty, the terminals with kitty graphics in tmux.

With sixel and iTerm2 images a toast or dialog over the art replaces all of it with the initials block until it
closes: these images can't be partly covered.

## Why sixel and iTerm2 images are off in tmux

Checked with foot and WezTerm: after a split, tmux painted the art over the other pane, and after a window switch the
art was gone. Unlike kitty placeholders and half blocks, those images aren't text cells, so tmux can't move, clip or
redraw them. Setting `ui.images.protocol` to `sixel` or `iterm` still uses them in tmux.
