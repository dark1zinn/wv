import { expect, test } from "bun:test";
import { argsProblem, findCommand } from "../../../src/cli/args.ts";
import type { CliContext } from "../../../src/cli/context.ts";
import { rootCommand } from "../../../src/cli/index.ts";
import { createOut, parseGlobals } from "../../../src/cli/output.ts";
import { defaultConfig } from "../../../src/core/config/load.ts";
import { resolvePaths } from "../../../src/core/paths.ts";

const env = { HOME: "/nonexistent" };
const ctx: CliContext = {
  globals: parseGlobals([]).globals,
  out: createOut(parseGlobals([]).globals),
  paths: resolvePaths({ env }),
  env,
  config: async () => defaultConfig,
};

/** `line` split like a shell does for the plain words and "quoted ones" used here. */
async function check(line: string) {
  const argv = [...line.matchAll(/"([^"]*)"|\S+/g)].map((m) => m[1] ?? m[0]);
  const found = await findCommand(rootCommand(ctx), parseGlobals(argv).rest);
  return { problem: await argsProblem(found), command: found.path.join(" ") };
}

test.each([
  // Unknown options: ignoring one could do the opposite of what was asked.
  ["sync --dry-rnu", "Unknown option --dry-rnu", "wv sync"],
  ["play --nope", "Unknown option --nope", "wv play"],
  ["play some song --shufle", "Unknown option --shufle", "wv play"],
  ["search x --limt=5", "Unknown option --limt", "wv search"],
  ["daemon logs --folow", "Unknown option --folow", "wv daemon logs"],
  ["queue --nope", "Unknown option --nope", "wv queue"],
  ["login ytmusic --no-browser", "Unknown option --no-browser", "wv login"],
  ["next --version", "Unknown option --version", "wv next"],
  ["--nope", "Unknown option --nope", "wv"],
  ["daemon logs -x", "Unknown option -x", "wv daemon logs"],
  ["seek --10", "Unknown option --10", "wv seek"],
  [
    "config set library.root -x",
    "Unknown option -x (if it isn't an option, put -- before it)",
    "wv config set",
  ],
  // Extra words.
  ["next foo", "Unexpected argument foo", "wv next"],
  ["seek +10 +20", "Unexpected argument +20", "wv seek"],
  ["config set ui.theme gruvbox dark", "Unexpected argument dark", "wv config set"],
  ["discord private on off", "Unexpected argument off", "wv discord"],
  ["update-tools nope", "Unexpected argument nope", "wv update-tools"],
  ["next -- foo", "Unexpected argument foo", "wv next"],
  // Words where a subcommand goes, whoever dispatches it.
  ["sync nope", "Unknown command nope", "wv sync"],
  ["downloads --limit 5 nope", "Unknown command nope", "wv downloads"],
  ["queue nope", "Unknown command nope", "wv queue"],
  ["nope --json", "Unknown command nope", "wv"],
  // The subcommand wouldn't see these.
  ["sync --dry-run undo", "Option --dry-run can't come before undo", "wv sync undo"],
  ["--shuffle play x", "Option --shuffle can't come before play", "wv play"],
])("%s is refused", async (line, problem, command) => {
  expect(await check(line)).toEqual({ problem, command });
});

test.each([
  "play artist song - live --album --shuffle --at 1:23",
  "play --source=ytmusic artist song",
  "play -- --a song named like an option",
  'search "a query" --type track,album --limit 5',
  "seek -10",
  "seek -1:23",
  "seek 50%",
  "volume -5",
  "volume up",
  "queue",
  "queue add artist song --next",
  "queue rm 1 2 3",
  "queue mv 1 2",
  "status --json --format {title}",
  "status --format --",
  "sync --dry-run --playlist issues",
  "sync resolve 3 link abc",
  "playlist Road Trip 2026 --tracks",
  "playlist link a b --mode push:spotify --yes",
  "playlist create Road Trip --on spotify --description x",
  "like artist song",
  "link a b",
  "link some long name --service ytmusic --id -x_y",
  "unlink some long name --service ytmusic",
  "library liked --play --shuffle",
  "library scan --full",
  "login ytmusic --browser zen --profile /x --method import",
  "login spotify --api --no-open",
  "logout spotify-web",
  "download artist song --track --format opus",
  "downloads --status failed --follow",
  "downloads cancel 1 2 --all",
  "discord private on",
  "events --waybar --topics player --tooltip x",
  "config set ui.theme gruvbox-dark",
  "config set some.key -- -5",
  "daemon logs -f",
  "daemon install-service --uninstall",
  "daemon --foreground",
  "completions --playlists",
  "completions zsh --quiet",
  "doctor --fix",
  "lyrics --follow",
])("%s is accepted", async (line) => {
  expect((await check(line)).problem).toBeUndefined();
});
