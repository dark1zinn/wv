# Accounts, playlists and sync

wv needs no account: songs that aren't in your library stream from YouTube Music anonymously. Accounts add your
playlists and likes.

```sh
wv login spotify                     # web player session, read from your browser (log in to open.spotify.com there first)
wv login spotify --api               # official Web API: OAuth with your own Client ID (Premium)
wv login ytmusic                     # read from your browser too (log in to music.youtube.com there first)
wv login ytmusic --browser firefox   # another browser than your default one
wv login ytmusic --method paste      # or browser | import; pasted values are read hidden, never from argv
wv accounts                          # login state, roles, last sync
wv sync                              # pull playlists and likes now, then sync linked groups (also every sync.interval)
wv sync --dry-run [--playlist name]  # show what group syncs would write
wv sync undo                         # revert the last sync/like run
wv sync issues                       # tracks that couldn't be matched or written
wv sync resolve ID skip | retry | link EXTERNAL_ID
wv playlist                          # list groups and playlists (S = Spotify, Y = YouTube Music)
wv playlist "name" [--shuffle | --queue | --tracks]   # a playlist or a linked group
wv playlist link "a" "b" [--mode view|mirror|push:spotify|push:ytmusic] [--yes]
wv playlist link                     # suggest pairs with the same name
wv playlist unlink "name"
wv playlist create "name" --on spotify|ytmusic
wv like ["query"] / wv unlike ["query"]   # on every service in likes.write_to (no query: the playing track)
wv link "track a" "track b"          # same song: merge b into a (queries or track ids)
wv link "track" --service ytmusic --id VIDEO_ID   # pin the right match; wv unlink "track" --service ytmusic splits it
wv library liked [--source spotify|ytmusic] [--play [--shuffle]]
wv logout spotify | spotify-web | spotify-api | ytmusic
wv update-manifests                  # signed spotify-web manifest update (secrets and query hashes)
```

wv reads the login from your default browser. If you aren't logged in there, or wv can't use it, it lists the browsers
it found and you pick one. It finds every browser based on Chromium (Chrome, Brave, Edge, Vivaldi, Helium, …) or Firefox
(Zen, LibreWolf, Floorp, …), also from Snap and Flatpak. Choose one yourself with `--browser zen`; if its profile is in
an unusual place, add `--profile /path/to/profile`. With any other browser, such as Safari, use `--method paste`.

For `--api`, create an app in the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) with the
redirect URI `http://127.0.0.1:8000/callback`, then set `providers.spotify_api.enabled = true` and
`providers.spotify_api.client_id` in the config. The Spotify login has to be renewed every 6 months; `wv accounts`
warns from day 165. Logins live in the OS keyring (a 0600 file when there is none).

`spotify-web` uses Spotify's private web-player API with your session cookie, which goes against Spotify's terms
and can break without notice. Playlists and likes from Spotify still play through YouTube Music (or local files).

Linked playlists are one group: `view` only plays them together, `mirror` keeps both in sync both ways, `push`
copies one service onto the other. The first mirror/push sync shows its plan and waits for your approval
(`wv playlist link` asks; otherwise `wv sync --playlist "name" --confirm`).

Songs that aren't in your library stream from YouTube Music without an account. Local files always win when
`sources.order` lists `local` first (the default). Tracks without a file are matched on YouTube Music; matches
below 0.72 confidence still play but `wv status` marks them as uncertain. Spotify can be the source too (below).

## Spotify as a source

Tracks linked to Spotify can play through Spotify instead of YouTube Music. wv never gets the audio: it
remote-controls a Spotify device through the official Web API, so it needs the `--api` login and **Spotify
Premium** (Spotify refuses playback control on free accounts). It is off by default.

```sh
wv login spotify --api                         # once: the Web API login (see above)
wv config set sources.spotify.enabled true     # play from Spotify (also in the TUI's Settings)
wv devices                                     # devices Spotify knows, the one wv plays on, and what's wrong if it can't
wv config set sources.spotify.device "Kitchen" # a fixed device; empty = the active one, else the first that can
wv config set sources.spotify.engine librespot # or spotify-connect (default)
wv login spotify --librespot                   # log librespot in (once)
```

Two engines play it:

- `spotify-connect` (default): one of your own Spotify apps or speakers plays, and has to be running. wv starts,
  pauses and seeks it like a remote. The device keeps its own volume: wv shows it and changes it only when you do.
- `librespot`: wv runs [librespot](https://github.com/librespot-org/librespot) as a private device named `wv`, so the
  audio comes out of this machine without a Spotify app. librespot is an **unofficial** client that goes against
  Spotify's terms and breaks when Spotify changes its backend. wv doesn't download it: install it yourself (0.8 or
  newer, e.g. from your distribution); `wv doctor` checks it.

The order comes from `sources.order`: local files first, then Spotify, then YouTube Music. When Spotify is on and
not listed there, it goes right before `ytmusic`. Tracks Spotify can't play (no Spotify link, not in your region)
play from YouTube Music, and so does everything while Spotify can't play at all (no device online, not Premium,
login expired): wv tries Spotify again a little later. The now-playing bar and `wv status` show which engine plays.

mpv features don't apply to Spotify tracks: no equalizer, no `playback.normalize`, no codec or bitrate shown, and no
gapless change between a Spotify track and one from another source.
