# Accessibility

wv has three ways in: the full-screen TUI (`wv`), plain mode (`wv --plain`) and the command line (`wv play …`). With a
screen reader, use plain mode or the command line. The TUI redraws the whole screen and a screen reader can't follow it.

## Plain mode

```sh
wv --plain
```

A prompt plus numbered menus. Everything is printed as ordinary lines, one after another. Nothing is redrawn and no
colours, cursor movement, box drawing, icons or spinners are used. Every state is a word ("Paused", "shuffle off",
"downloading, 42 percent"). It works with `TERM=dumb`, and on a terminal with `TERM=dumb` a bare `wv` starts it on its
own.

- Type a number to pick from the last list or menu shown, or type a command at any time without the menu: `play
harbor lights`, `pause`, `next`, `volume 40`, `now`, `queue`, `liked`, `playlists`, `lyrics`, `help`.
- Long lists come in pages of 10. Type `more` for the next page and `back` for the list before. Numbers keep counting
  across pages.
- When a search matches several things, they are listed and you pick one by number.
- Song changes and errors are said as one line when they happen. If you are typing, the line waits until you press
  Enter, so your typing is never interrupted. Skipping several songs quickly is said once. `announce off` turns this
  off and `announce on` turns it back on.
- `lyrics follow` says each line of the song as it is sung. `lyrics stop` ends it.
- Ctrl-C clears what you typed. Ctrl-C twice on an empty line, Ctrl-D or `quit` leaves plain mode. The music keeps
  playing. `stop daemon` stops the music too.
- If the background daemon stops, plain mode says so. Type `restart` to start it again.

Plain mode also reads commands from a pipe, one per line, and prints no prompt:

```sh
printf 'play harbor lights\nnow\n' | wv --plain
```

## The command line

Every action is a command. Commands print plain text and set exit codes that scripts can check (`wv --help` lists
them). For example: `wv status`, `wv play QUERY`, `wv queue`, `wv like`, `wv lyrics`. Add `--json` for output another
program can read. Errors go to stderr as one line.

## Colour and icons

- `NO_COLOR=1` (see [no-color.org](https://no-color.org)) turns colour off in the command line and switches the TUI to
  the `mono` theme. `--no-color` turns colour off for a single command.
- Themes: `wv config set ui.theme high-contrast` uses strong contrast (at least 7:1 for text). `mono` uses no colour.
  The default, `auto`, picks a light or dark theme from your terminal's background.
- No state is shown by colour only. Each one also has a symbol or a word.
- Icons: the default needs a Nerd Font. `wv config set ui.icons unicode` uses standard symbols. `ascii` uses plain
  characters like `>`, `||` and `!!`.

## Motion

`wv config set ui.reduce_motion true` stops scrolling titles and spinners and moves the progress bar once a second. In
the [Zen layout](tui.md#zen) it also turns off every animation, and the controls no longer hide by themselves.

## Keyboard only

Everything in the TUI works from the keyboard and the mouse is optional (`ui.mouse = false` turns it off). `?` lists
every key. `:` or Ctrl-P opens the command palette, where you can find any action by typing its name. The focused row
is always marked with a bar as well as a highlight. `ui.keymap` can be `default`, `vim` or `helix`.

## What is not accessible

- The full-screen TUI with a screen reader. It redraws in place, so screen readers read fragments or nothing. Use plain
  mode or the command line.
- Album art in the TUI has no text description. The track title, artist and album are always shown as text next to
  it.
- Signing in (`wv login`) may open a browser window. Follow the browser's own accessibility.
