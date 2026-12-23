# Runtime dependencies

Every direct runtime dependency needs a one-line justification here (target: fewer than 12).

| Package          | Version | Why                                                                                                   |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `@opentui/core`  | 0.9.19  | TUI renderer with a native diffing core, Yoga layout, mouse and kitty keyboard input.                 |
| `@opentui/solid` | 0.9.19  | Solid bindings for OpenTUI: JSX components, hooks and the JSX transform (Bun plugin) for the TUI.     |
| `citty`          | 0.2.2   | Small subcommand router with lazy-loaded commands, so `wv next` doesn't load `wv doctor`.             |
| `solid-js`       | 1.9.21  | Fine-grained reactivity for the TUI: only the cells whose signals change are redrawn.                 |
| `valibot`        | 1.6.0   | Tree-shakeable validation for config, IPC payloads and provider responses at trust boundaries.        |
| `youtubei.js`    | 18.3.0  | InnerTube client for YouTube Music metadata (search, album, artist, track); not used for stream URLs. |

Dev only: `@types/bun`.
