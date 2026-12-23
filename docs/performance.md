# Performance

wv's performance budgets and how to check them. Run the bench before a release and after changes to the
daemon's hot paths, the database or the TUI, and update the results below.

## Budgets

| Metric                                             | Budget                                    |
| -------------------------------------------------- | ----------------------------------------- |
| `wv next` (compiled, warm daemon)                  | ≤ 60 ms p95 wall time                     |
| TUI first frame                                    | ≤ 150 ms (cached state)                   |
| TUI frame render (scrolling, switching views, `/`) | ≤ 8 ms typical (p50), ≤ 16 ms worst (max) |
| TUI frame while the Zen layout moves               | ≤ 4 ms typical (p50), ≤ 16 ms worst (max) |
| Track change, local / cached URL                   | ≤ 150 ms / ≤ 400 ms p95                   |
| Track change, fresh resolve                        | ≤ 2 s (not measured, see below)           |
| Local search, 100k tracks                          | ≤ 20 ms p95                               |
| Daemon idle                                        | < 0.5 % CPU, < 120 MB RSS (excluding mpv) |

CLI start (`wv --version`), daemon start and the daemon's memory after playback have no budget; the bench reports them
so changes show.

## Running it

```sh
bun scripts/build.ts                     # the bench times the compiled binary; rebuild after changes
bun scripts/bench.ts                     # everything, about 1.5 minutes; exits 1 when a budget is missed
bun scripts/bench.ts --only search,tui   # some benches: cli, start, idle, next, search, track-change, tui
bun scripts/bench.ts --json              # machine-readable results on stdout
bun scripts/bench.ts --no-fail           # print only, exit 0
bun scripts/bench.ts --idle 10           # shorter idle sampling (default 60 s)
bun scripts/bench.ts --binary dist/wv-linux-arm64
```

### In CI

Every push builds and benches its commit and the one before it on the same machine, in turns, and compares the best
results (`scripts/bench-ci.ts`; the table is in the run's summary). It fails when a result is 1.5× slower than before
and by more than 2 ms (memory: 15 MiB), or takes more than twice its budget: CI machines are slower than the one the
budgets are for. Worst cases ("max") and idle use are left out, they are mostly noise there. To run it yourself:
`bun scripts/build.ts && bun scripts/bench-ci.ts --base HEAD~1`.

### On your machine

Run it from the dev shell on an otherwise idle machine: builds, tests or a browser running alongside show up as noise,
mostly in the max values and in daemon start.

What each bench does:

- **Library**: a synthetic 100k-track library, the same on every run (seeded). 80 % local files, 20 % YouTube
  Music-only tracks with a link; common words follow a Zipf curve ("love" is in 13 % of tracks, "the" in many artist
  names), the rest of the words are a long made-up tail.
- **cli, start, idle, next**: the compiled binary against a real daemon in a temp sandbox: own XDG dirs, no session
  bus (no keyring, MPRIS or notifications), Discord off, every provider off, no accounts, no network, mpv with
  `--ao=null`. `start` starts the daemon 10 times over the 100k-track database and waits for its socket. `idle` samples
  the daemon's CPU time and RSS from `/proc` for a minute, after a 5 s settle (Linux only). `next` plays four short
  tones and times `wv next` 50 times after 5 warm-up runs; mpv really loads each file.
- **search**: `library.search` as the daemon runs it (local only), 65 queries × 5 rounds: artist names, titles, first
  words, 3-letter prefixes, artist + title, a typo, and the worst cases ("the", "lo", "love").
- **track-change**: `player.next` until the engine gets the load, with the daemon's player, resolver and database and a
  fake engine (mpv's own load time is in `next`). Local files, and streams with a cached URL. A fresh resolve needs
  YouTube and yt-dlp, so it isn't measured here.
- **tui**: `runTuiBench()` from `src/tui/bench.ts`: the TUI on a test renderer with an in-memory daemon, a 100k-row
  list. Also `wv --bench` in a terminal.

The bench notes when the binary is older than the sources, and when it was built with Nix's Bun: such a binary carries
a `/nix/store` interpreter and is bigger than a release build (docs/adr/0001), so its start-up numbers are a little
worse than what users get.

## Results

AMD Ryzen 5 5500U (6 cores, 12 threads), 17 GiB RAM, Linux 7.3.9 x64, Bun 1.5.0 from the dev shell, binary built with
Nix's Bun (AOT), 2026-12-22. Two full runs, other work running on the machine; ranges are the two runs.

| Metric                           | Result             | Budget    |      |
| -------------------------------- | ------------------ | --------- | ---- |
| `wv --version` p50 / p95         | 8.0 / 9.4–9.8 ms   |           |      |
| daemon start p50                 | 168–221 ms         |           |      |
| daemon idle CPU                  | 0.02–0.03 %        | < 0.5 %   | ok   |
| daemon idle RSS                  | 56 MiB             | < 120 MB  | ok   |
| `wv next` p95                    | 12.6–13.2 ms       | ≤ 60 ms   | ok   |
| daemon RSS after playback        | 67 MiB             |           |      |
| local search p50 / p95           | 5.8 / 20.2–21.0 ms | ≤ 20 ms   | miss |
| local search max ("lo")          | 34–36 ms           |           |      |
| track change, local p95          | 0.24–0.27 ms       | ≤ 150 ms  | ok   |
| track change, cached URL p95     | 0.40–0.41 ms       | ≤ 400 ms  | ok   |
| TUI first frame                  | 29–38 ms           | ≤ 150 ms  | ok   |
| TUI scroll p50 / max (100k rows) | 1.3 / 7.8–9.6 ms   | 8 / 16 ms | ok   |
| TUI view switch p50 / max        | 1.5 / 4.3–4.7 ms   | 8 / 16 ms | ok   |
| TUI `/` filter typing p50 / max  | 3.4 / 10.7–11.5 ms | 8 / 16 ms | ok   |
| TUI Zen moving p50 / max¹        | 1.2 / 4.0 ms       | 4 / 16 ms | ok   |

¹ Measured later, on 2026-12-23, with `wv --bench` from source.

The whole run takes about 85 s; most of it is the minute of idle sampling.

## Misses and what was found

**Local search, p95 just over 20 ms.** The remaining cost is SQLite FTS5's bm25 ranking: `ORDER BY rank` scores every
matching track (about 1 µs each), so a one-word query that matches a large part of the library pays for all of it:
"the" (43k matches), "lo" (24k, a prefix), "love" (13k) take 20–35 ms. Every other query is under 15 ms. Making those
cheaper means ranking fewer rows (for example only title matches, or an unranked sample when a word matches thousands
of tracks), which changes which tracks come first; that's left for a deliberate decision.

Fixed while measuring:

- Search took 1–7 s per query on 100k tracks. `tracks.album_id`, `track_artists.artist_id` and
  `albums.album_artist_id` had no index, so the "has a local file" checks behind album and artist hits scanned whole
  tables per candidate. Migration 0008 adds the indexes; the album lookup also runs its cheap name test before that
  check now (SQLite ran the check for every album).
- A typo query falls back to "any word". With a word like "the" in it, that ranked most of the library (~50 ms). Words
  that match more than 2,000 tracks are now left out of the fallback while a rarer one remains.
- Scoring the candidates (fuzzy ratios in `src/core/text/fuzzy.ts`) was a third of the time: the LCS now runs
  bit-parallel over code points and the token-set split uses one merge pass. Same results, 2–3× faster; the matcher
  gains too.
- The TUI's `/` filter rebuilt and re-lowercased all 100k rows on every key (about 50 ms a frame). It now refilters
  only what changed.

**Daemon start** has no budget, but about 150 ms of its 170–220 ms is `PRAGMA quick_check` over the 40 MB database
(it checks for corruption). The first command after the daemon starts waits for it.

## Size of the executable

Linux x64, built with Bun's own 1.5.0:

| Build                                                       | Executable | Download |
| ----------------------------------------------------------- | ---------- | -------- |
| `aot` only                                                  | 111.6 MiB  | 51 MB    |
| and `trim` with nothing else                                | 111.6 MiB  | 51 MB    |
| and English locale data only, no embedded function source   | 101.6 MiB  | 45 MB    |
| and a list of unused parts to remove (what `build.ts` does) | 93.2 MiB   | 40 MB    |

`trim` alone finds nothing: OpenTUI uses `eval` and dynamic `require`, so Bun can't tell what is unused and keeps it.
Trimming doesn't make wv faster or slower. A part that is removed and used after all ends the process, so the
end-to-end tests also run against the executable: `WV_E2E_BIN=dist/wv-linux-x64 bun test test/e2e`.
