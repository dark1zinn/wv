# Waybar

A custom module fed by `wv events`. It updates the moment the track or state changes, hides itself while nothing
plays, and survives daemon restarts. `--no-daemon` keeps the bar from starting a daemon you stopped.

## JSON module (tooltip and CSS classes)

`~/.config/waybar/config.jsonc`, then add `"custom/wv"` to `modules-left`, `modules-center` or `modules-right`:

```jsonc
"custom/wv": {
  "exec": "wv --no-daemon events --waybar --format '{icon} {artist} — {title}' --tooltip '{title}\\n{artists}\\n{album} ({source})'",
  "return-type": "json",
  "restart-interval": 5,
  "max-length": 60,
  "on-click": "wv --no-daemon -q toggle",
  "on-click-right": "wv --no-daemon -q next",
  "on-scroll-up": "wv --no-daemon -q next",
  "on-scroll-down": "wv --no-daemon -q prev"
}
```

- Each line is `{"text", "tooltip", "class", "alt"}`, already Pango-escaped (leave Waybar's `escape` off).
- `class` is `playing`, `paused`, `stopped`, or `offline` while the daemon isn't running.
- `restart-interval` only matters if the stream ends, e.g. after upgrading wv while the old daemon still runs.
- In JSON, `\\n` reaches wv as `\n`, which starts a new tooltip line.

`~/.config/waybar/style.css`:

```css
#custom-wv.paused {
  opacity: 0.6;
}
#custom-wv.offline {
  opacity: 0.4;
}
```

## Text module

Without `--waybar`, each line is the plain text (empty while nothing plays):

```jsonc
"custom/wv": {
  "exec": "wv --no-daemon events --format '{artist} — {title}'",
  "restart-interval": 5,
  "escape": true,
  "on-click": "wv --no-daemon -q toggle",
  "on-scroll-up": "wv --no-daemon -q next",
  "on-scroll-down": "wv --no-daemon -q prev"
}
```

Here `escape: true` matters: titles with `&` or `<` would otherwise be read as Pango markup.

Playback position (`{position}`) works too and redraws once a second while playing, but a bar usually doesn't need it.
