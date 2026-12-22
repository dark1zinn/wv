import { expect, test } from "bun:test";
import { type LoginFlags, loginTarget } from "../../../src/cli/commands/accounts.ts";
import { CliError, Exit } from "../../../src/cli/exit.ts";

function usageError(name: string, f: LoginFlags): string {
  try {
    loginTarget(name, f);
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    expect((e as CliError).exit).toBe(Exit.usage);
    return (e as CliError).message;
  }
  throw new Error(`wv login ${name} ${JSON.stringify(f)} was accepted`);
}

test("wv login picks the provider or librespot from the flags", () => {
  expect(loginTarget("spotify", {})).toBe("spotify-web");
  expect(loginTarget("spotify", { web: true, method: "paste" })).toBe("spotify-web");
  expect(loginTarget("spotify", { api: true })).toBe("spotify-api");
  expect(loginTarget("spotify", { librespot: true })).toBe("librespot");
  // citty passes unset booleans as false.
  expect(loginTarget("spotify", { api: false, web: false, librespot: true })).toBe("librespot");
  expect(loginTarget("ytmusic", { browser: "firefox" })).toBe("ytmusic");
  expect(loginTarget("youtube-music", {})).toBe("ytmusic");
});

test("conflicting login flags are usage errors", () => {
  expect(usageError("spotify", { api: true, librespot: true })).toBe(
    "use only one of --api, --librespot",
  );
  expect(usageError("spotify", { api: true, web: true, librespot: true })).toBe(
    "use only one of --api, --web, --librespot",
  );
  expect(usageError("spotify", { librespot: true, method: "browser" })).toContain(
    "--method doesn't apply to --librespot",
  );
  expect(usageError("spotify", { librespot: true, browser: "chrome" })).toContain("--browser");
  expect(usageError("spotify", { librespot: true, profile: "Default" })).toContain("--profile");
  expect(usageError("ytmusic", { librespot: true })).toBe(
    "--api/--web/--librespot only apply to spotify",
  );
  expect(usageError("deezer", {})).toContain("unknown service deezer");
});
