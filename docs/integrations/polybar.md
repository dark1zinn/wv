# Polybar

A `custom/script` module with `tail = true`: Polybar keeps `wv events` running and shows its latest line. The line is
empty while nothing plays or the daemon isn't running, and the stream reconnects by itself when the daemon comes back.

```ini
[module/wv]
type = custom/script
exec = wv --no-daemon events --format '{icon} {artist} — {title}'
tail = true
format = <label>
label = %output:0:60:…%
click-left = wv --no-daemon -q toggle
click-right = wv --no-daemon -q next
scroll-up = wv --no-daemon -q next
scroll-down = wv --no-daemon -q prev
```

Add `wv` to one of the bar's `modules-left`, `modules-center` or `modules-right`.

`--no-daemon` keeps Polybar from starting a daemon you stopped. `{icon}` follows `ui.icons` in wv's config: `nerd`
needs a Nerd Font in the bar; `unicode` or `ascii` work with any font.
