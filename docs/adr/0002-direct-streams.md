# 0002: stream URLs straight from YouTube, with yt-dlp behind it

Date: 2026-12-21 · accepted by the owner · changes PLAN §9.4 (yt-dlp resolves every stream) ·
`src/providers/ytmusic/stream.ts`, `src/daemon/streams.ts`

## Problem

A track that wasn't cached took about 11 s to start (budget: 2 s, PLAN §24). yt-dlp needed 7 s logged out and 10 s
logged in: start-up 0.6, watch page 1.6, client config 0.5, player code 0.7, player requests 0.8, solving the player's
JavaScript challenge 1.7, an HLS playlist wv doesn't use 1.1.

## Decision

wv asks YouTube's player endpoint itself, as the visionOS app (yt-dlp's `visionos` client): plain opus and AAC URLs, no
challenge, no cookies. Measured on a real library: tracks play after 2.2 s (median), 1.1 s of it mpv connecting.

yt-dlp still resolves a stream when:

- the direct way fails for the video (age limit, region, live) or a direct URL failed to play;
- it failed three times in a row or YouTube asked for a bot check: then for an hour, with a warning in the log;
- the logged-in account has YouTube Premium, whose better formats need the login. yt-dlp tells wv which accounts do.

Downloads always use yt-dlp. With a login it also runs in the background once a day, to see whether the account has
Premium by now.

## What we learned

- **Visitor id:** without one YouTube answers with a bot check. `visitor_id` issues them. With about one in four, URLs
  serve their start and refuse the rest for good, whatever the video; with the others everything works. So wv checks
  the middle of the file too, replaces an id that fails, and keeps one that works across restarts.
- **Fresh URLs** answer 403 for up to 1.4 s. wv asks until they work instead of waiting a fixed time.
- yt-dlp with `player_client=visionos` took 2.9 s, but gets a new visitor id every run and so breaks for some of them.

- **Logins:** an imported YouTube login is signed out 15–18 minutes later, because the browser it came from renews its
  session. Running yt-dlp with it doesn't prevent that (tried with a run at 9 minutes). wv imports it again when a
  library call or yt-dlp finds it signed out.

## Cost

When YouTube changes this client, starts are slow again (yt-dlp) until wv is updated. The client's identity (`CLIENT`)
is copied from yt-dlp's `extractor/youtube/_base.py`: look there first.
