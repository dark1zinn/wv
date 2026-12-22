# Downloads

```sh
wv download "artist song"            # same matching as wv play (--track | --album | --artist, --source local|ytmusic)
wv download --playlist "name"        # a playlist or a linked group
wv download --liked [--service spotify|ytmusic]
wv download --current [--format opus|m4a|mp3]
wv downloads [--status queued,failed] [--limit N]   # jobs, progress and counts
wv downloads --follow                # watch until the queue is empty; Ctrl-C only stops watching
wv downloads cancel ID… | --all
wv downloads retry ID… | --failed
```

The daemon downloads in the background from YouTube Music (`downloads.concurrency` at a time, default 2), tags the
files with the catalog's metadata, cover art and lyrics, and moves them into `library.root` (default `~/Music`) at
`library.template`, by default `{album_artist}/{album} ({year})/{track:02} - {title}`. The format is
`library.format` (`opus` by default) unless `--format` says otherwise. Tracks that already have a local file are
skipped.
