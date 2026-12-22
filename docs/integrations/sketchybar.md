# SketchyBar

SketchyBar items are updated with `sketchybar --set`. Feed one from `wv events --format`, which prints a line each
time the track or state changes (an empty line while nothing plays or the daemon isn't running) and reconnects by
itself.

In `~/.config/sketchybar/sketchybarrc`:

```sh
sketchybar --add item wv right \
           --set wv icon.drawing=off label.max_chars=50 drawing=off \
                 click_script='if [ "$BUTTON" = right ]; then wv --no-daemon -q next; else wv --no-daemon -q toggle; fi'

# Keeps running alongside SketchyBar; `pkill -f "wv --no-daemon events"` stops it.
pkill -f "wv --no-daemon events" 2>/dev/null
(wv --no-daemon events --format '{icon} {artist} — {title}' | while IFS= read -r line; do
  if [ -n "$line" ]; then
    sketchybar --set wv drawing=on label="$line"
  else
    sketchybar --set wv drawing=off
  fi
done) &
```

`--no-daemon` keeps the bar from starting a daemon you stopped. Left click toggles play/pause, right click skips.
