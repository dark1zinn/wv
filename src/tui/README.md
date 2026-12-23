# TUI shell: architecture and view contract

How the full-screen interface is built, and the contract for code that adds views on top of its shell.

## Architecture

- **One painter.** `components/screen.ts` is a single full-screen OpenTUI renderable. Each frame it paints every region
  from store state with `Canvas` (`components/canvas.ts`: `text`, `textR`, `fill`, `box`, all clipped and themed):
  title bar, sidebar and now-playing bar, mode line (`frame.ts`), main pane (`main.ts`), right pane (`right.ts`), then
  the overlays (`overlays.ts`). Only visible rows are drawn, so long lists cost nothing. Solid mounts the painter and
  feeds the keyboard (`app.tsx`).
- **Hit map.** While painting, regions register mouse targets (`c.hit({ rect, click, dblclick, wheel, drag })`). The
  topmost target wins; for the wheel, the topmost one with `wheel`. Modal overlays (palette, help, dialogs) cover the
  whole screen, so nothing under them reacts to a click. A list row's segment (`Seg.click`) can be a button.
  Bursts (wheel, drags) show at once and send only their last value (`setVolume`, `nudgeSeek` in `store/actions.ts`).
- **Repaint.** The screen repaints when the store signals a change (`store.touch()`). A 4 Hz clock (1 Hz with
  `reduce_motion`) also repaints while a track plays, and a faster one while Zen moves. The terminal only receives
  the cells that changed.
- **Store** (`store/index.ts`) holds plain mutable state. `touch()` repaints; `invalidate()` also rebuilds view rows
  (they are cached per `dataVersion`).
- **Layout.** `layout.ts` turns the size, the info toggle and `ui.layout` into pane widths: `auto` follows the
  breakpoints, `compact` keeps the icon sidebar and no info pane at any width, `wide` keeps the full sidebar and the
  info pane while the main pane stays 40 columns wide. Below 30×10 the screen says it is too small and how big it must
  be (keys still work).
- **Clipping.** The main pane draws its content inside `c.clip(inner, …)`: text and fills stop at the border, so a
  view never draws into a neighbour on a small screen.

## Store API (what views use)

| Member                                                                                                   | Use                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.d`                                                                                                | Daemon mirror: `player`, `queue`, `providers`, `playlists`, `groups`, `downloads`, `issues`, `lyrics` (playing track), `likedTotal`, `discord` (presence state), `network` (online or not), `config`. Read only; notifications keep it fresh. |
| `store.position()`                                                                                       | Playback position now (interpolated from `sampledAt`).                                                                                                                                                                                        |
| `store.call(method, params)`                                                                             | Daemon call. Never throws: errors become error toasts and resolve `undefined`. Never `await` it in a key handler; update state optimistically and reconcile in `.then`.                                                                       |
| `store.request(method, params)`                                                                          | Same call, but it rejects on error (for loaders that report errors themselves).                                                                                                                                                               |
| `store.resource(key, load, tags)`                                                                        | Load data once and cache it (`.data`). It refetches in the background on notifications for `tags` (`library`, `playlists`, `downloads`, `issues`, `queue`, `providers`, `spotify`).                                                           |
| `store.spotifySource(fresh?)`                                                                            | `spotify.devices` as a resource (Settings, Accounts): refetched on `auth.changed` and `sources.*` changes, or now with `fresh`.                                                                                                               |
| `store.paged(key, fetch, tags)`                                                                          | `PagedList`: windows of 200, `get(i)`, `ensure(from, to)`, `total`, `loaded()`.                                                                                                                                                               |
| `store.viewState(key, init)`                                                                             | Session-lived state of a view (search query, selected settings row, …).                                                                                                                                                                       |
| `store.invalidate()` / `store.touch()`                                                                   | Data changed (rebuild rows) / only repaint.                                                                                                                                                                                                   |
| `store.toast(text, level, { action?, tag? })`                                                            | `info`/`warn` live 4 s; `error` stays until Esc. With `action`, Enter runs it while the toast shows and the toast stays until used or Esc. All go to Messages.                                                                                |
| `store.openDialog(dialog)` / `closeOverlay()`                                                            | Modal dialog (see `Dialog` in `views/types.ts`).                                                                                                                                                                                              |
| `store.goView(ref)`                                                                                      | Open a view (clears the filter, NORMAL, focus main, persisted as the last view).                                                                                                                                                              |
| `store.rows()`, `currentRow()`, `selectedRows()`, `selectedTracks()`, `targetTracks()`, `cursor()`       | Filtered rows, cursor row, selection, the tracks an action applies to (selection or playing track).                                                                                                                                           |
| `store.setPlayer(snap)` / `setQueue(view)` / `patchLiked(ids, fn)` / `refresh(tag)` / `refetchNow(part)` | Reconcile with replies.                                                                                                                                                                                                                       |
| `store.setDiscord({ enabled?, private? })`                                                               | Change Discord presence through `discord.set`: optimistic, reconciled with the reply, toasts what happened, restores the old state on failure.                                                                                                |
| `store.ui`                                                                                               | `view`, `focus`, `filter`, `insert`, `showInfo`, `overlay`, `yank`, `hint`, `recentSearches`. `addRecentSearch(q)` persists searches.                                                                                                         |
| `store.glyphs`, `store.theme`, `store.config`, `store.engine`                                            | Icon set, theme, effective config, keymap engine (`bindingsFor`, `keymap`).                                                                                                                                                                   |

Shared helpers: `actions.ts` exports `keyFor(store, action)`, `paste`, `playInContext`, `endSelection`, `moveBy`, and
`seekFraction`. `views/tracks.ts` exports `trackRow`, `trackRows`, `trackMatch`, and `isLowConfidence`.
`views/lists.ts` turns a `PagedList` into rows (`pagedRows`, `pagedTrackRows`) and a `{n} tracks · {length}` foot
(`tracksFoot`).
`components/confirm.ts` exports `confirmDialog` (a yes/no dialog for actions that write outside wv) and
`components/fixmatch.ts` exports `openFixMatch(store, track, { pin? })` (Sync review pins through `sync.resolve`).
Item rows that lay out columns may read `store.geo().iw`: rows are rebuilt when the list width changes.
Paged lists (`pagedRows`, `pagedTrackRows`) keep their rows while windows land when the row builder is a module-level
function: only the new window is converted, and the `/` filter only re-tests changed rows. Keep track-row builders
module-level; a closure (rows that read the store) rebuilds every row on each change.

## Adding a view

1. Write `views/<name>.ts` that exports a `ViewDef` (`views/types.ts`), then list it in `VIEWS()` in
   `views/registry.ts`.
2. View refs are `{ id, arg }`, keyed `id:arg`. Each key has its own cursor, scroll, and anchor. Arg conventions:
   `album:<id>`, `artist:<id>`, `playlist:<id>` (an account playlist), `playlist:g<id>` (a linked group), and
   `search:<query>` (a preset query from the palette's recent searches).
3. `kind`:
   - `tracks`: column header plus standard track rows.
   - `list`: item rows drawn from segments.
   - `custom`: you paint the content area in `draw(c, rect, ctx)`.
4. Rows (`Row`):
   - `header`: never selectable. It survives the filter. `style: "note"` draws it dim italic.
   - `track`: use `trackRow(t, n, extra)`. `num` is the `#` column. `playing` overrides the playing mark. `data` is yours.
   - `item`: `segs: Seg[]`, each with `text`, `fg` (theme token or `#rrggbb`), `w` (pad/truncate), `at` (column),
     `bold`/`italic`/`underline`. `match` is the text the `/` filter matches.
   - `loading`: a placeholder for a page that has not arrived.

   `rows(ctx)` is called again only after `store.invalidate()` (a resize invalidates too, so rows may size their
   segments from `store.geo().iw`). Fetch in `enter(ctx)` (each time the view opens) or
   `visible(ctx, from, to)` (on paint, with the visible range; while a filter is active the range is the whole list).

5. `title`, `crumb` (title-bar breadcrumb parts), `sub` (dim text after the title), `foot` (text on the bottom border),
   and `empty` (empty-state text) give the view its text.
6. Detail footer: `detail(row, ctx)` returns lines of segments. The shell draws a divider and the lines under the list
   (Downloads, Sync review, Accounts, Settings).
7. Actions:
   - `onAction(action, count, ctx)` gets every action first while the main pane has focus, plus `lyrics`,
     `fixMatch`, and `discordPrivate` from any pane. Return true when handled. Examples: Settings' `focusLeft`/`focusRight`
     cycle values; Downloads' `remove` cancels.
   - `open(row, ctx)` handles Enter. Without it, track rows play in `context(ctx)`. `context` defaults to the view's
     track rows; return `{ target }` to play a server-side list (Liked: `{ target: { liked: true } }`).
   - Actions that work the same from every view (the fix-match dialog) go in `ACTION_HOOKS` in `views/registry.ts`.
     Extra palette entries go in `COMMANDS`.
8. Own input (Search): set `insert: { onOpen, hint, key(k, ctx) }`. The shell enters INSERT on open (`onOpen`) or on
   `/`, and passes each key to `key` first. Return false to let the shell handle it: `Esc`/`Enter` leave INSERT, and
   `Up`/`Down` move. Views without `insert` get the `/` filter. Set `filterable: false` to disable it (Lyrics).
9. `hint(ctx)` replaces the NORMAL-mode hint on the mode line (Settings).

## Zen

The second layout of the same TUI (`ui.mode`, the `Z` key, `wv ui`). It has its own painter and navigation; the store,
views, actions, keymaps and overlays are the ones of the classic layout, so a view needs nothing special to work in it.

- **State** is in `store/zen.ts` (`store.zen`): the scene (`stage` or `browse`), which panels are open, the control Tab is
  on. Which part has the keys follows from `store.ui.focus`: `side` is the drawer, `main` the open view, `right` the stage
  or the up-next panel. So `targetTracks()` and friends mean the playing track wherever no list is in front.
- **Keys.** An action goes to the open view's `onAction` first, then to `zenAction`, then to the shell. A view that
  handles `focusLeft`/`focusRight` (Settings) keeps them; otherwise they open and close the drawer and up next.
- **Painter.** `components/zen.ts` draws a frame from the store and the tweens. Positions come from `zenGeometry` and
  `zenViewGeometry` in `layout.ts` (pure). `store.geo()` describes the open view, so list code and `geo().iw` work as
  usual; the drawer makes it narrower.
- **Motion.** `store.zen.tweens` (`store/tween.ts`) holds named values that move to a target. Drawing only reads
  `value(key)`; while `zen.busy()`, the app repaints at 30 frames per second (15 over SSH). With `reduce_motion` every
  move arrives at once. Fades are colours mixed into the row's background (`Canvas.fade`).
- **Colours.** wvd reads a palette from the cover (`ArtView.palette`); `theme/zen.ts` turns it into a gradient, an accent
  that keeps its contrast on both ends, and a full token set (`c.theme` while Zen paints). Draw with tokens and it fits.
- **Cover.** `art.cover(track)` and `art.drawCover` work from one image per track at any size: kitty places the same image
  again instead of getting a new one, half-blocks are scaled. Sixel and iTerm2 images show only at rest.

## Album art

`main.tsx` runs `images/detect.ts` before OpenTUI owns stdin; the result is `store.images` (fixed for the session).
`store.art` (`images/art.ts`) draws the playing track's art: the right pane calls `art.draw(c, slot, track, fallback)`
and the screen calls `art.finish(c)` after the overlays. The manager asks wvd for art sized to the slot in pixels
(`art.get`), loads and prepares it per protocol (kitty `kitty.ts`, `halfblock.ts`, `iterm.ts`, sixel through
OpenTUI's `drawImage`) and repaints when it is ready. Until then, and when a track has no art, `fallback` draws the
initials block.

- kitty art is placeholder cells (U+10EEEE + diacritics, fg = image id) and half-block art is `▀` cells: overlays cover
  them like any text. Uploads go through the renderer's output queue before the frame that shows them.
- Sixel and iTerm2 art is not cells: it is skipped while an overlay (anything filled after `c.recordCovers` is set)
  touches the slot, and comes back when the overlay closes.
- Ctrl-L calls `art.reset()` (send images again); leaving calls `art.dispose()` (deletes our kitty images).
- Tests: `StoreDeps.images` defaults to `none` (no `art.get` calls, frames unchanged); pass caps to test a protocol
  and `await store.art.settled()` for answers and loads. The PTY harness can play a kitty terminal (`kitty`, `cell`).

## Calling the daemon from a key handler

```ts
onAction(action, _n, { store }) {
  if (action !== "remove") return false;
  const row = store.currentRow();
  // optimistic: change store.d / view state now, then reconcile
  void store.call("downloads.cancel", { ids: [id] }).then((r) => {
    if (r) store.refresh("downloads");
  });
  store.toast(`Canceled download: ${title}`);
  return true;
}
```

## Accessibility

- Contrast: `test/unit/tui/contrast.test.ts` paints every view and overlay per theme and checks each colour pair that
  was drawn: text 4.5:1 (7:1 in `high-contrast`), borders, bars and icons 3:1. On a highlighted row everything is
  `sel_text`, so marks stay legible on any selection colour.
- Never colour-only: a state also changes a glyph or a word (`a11y.test.tsx` compares the characters of both states
  in `mono` with every icon set). New states need the same.
- Every action has a key in each keymap (or is part of one keymap's own selection model) and a palette entry, unless
  it only moves the cursor, focus or selection: give new actions a `palette` label in `keymap/actions.ts`.
- `reduce_motion`: no marquee, the progress bar moves in whole seconds, the clock ticks at 1 Hz.

## Performance

`bench.ts` (`wv --bench`) runs the App on the test renderer against an in-memory 100k-track library and times the first
frame and each frame while scrolling, opening views and typing in the filter (budgets: 150 ms first frame, frames
≤ 8 ms typical and ≤ 16 ms worst).

## Testing a view

- Store tests: `storeWithFake()` in `test/unit/tui/helpers.tsx` starts the fake daemon (`test/fakes/daemon.ts`, fixture
  library) and a loaded store with a fake clock. Drive it with `store.key("j")` or `store.run("open")`, then
  `await store.idle()` (waits until no daemon call is in flight). Assert `store.rows()`, `fake.calls`, `fake.state`,
  and `store.toasts`.
- Frames: `renderFrame(store, W, H)` mounts the App with `testRender`. Use `captureCharFrame()` for text snapshots
  and `mockMouse` for clicks. Snapshot at 120×36, 100×30, 80×24, and 64×22.
- PTY: `test/e2e/tui/harness.ts` (`startTui`) runs the real `wv` against the fake daemon.
