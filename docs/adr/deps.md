# Runtime dependencies

Every direct runtime dependency needs a one-line justification here (target: fewer than 12).

| Package   | Version | Why                                                                                            |
| --------- | ------- | ---------------------------------------------------------------------------------------------- |
| `citty`   | 0.2.2   | Small subcommand router with lazy-loaded commands, so `wv next` doesn't load `wv doctor`.      |
| `valibot` | 1.6.0   | Tree-shakeable validation for config, IPC payloads and provider responses at trust boundaries. |

Dev only: `@types/bun`.
