import { expect, test } from "bun:test";
import { CliError } from "../../../src/cli/exit.ts";
import { parseGlobals, shouldColor } from "../../../src/cli/output.ts";

test("global flags are accepted anywhere and stripped", () => {
  const { globals, rest } = parseGlobals([
    "status",
    "--json",
    "--color=never",
    "-q",
    "--socket",
    "/s",
    "--format",
    "x",
  ]);
  expect(globals).toMatchObject({ json: true, color: "never", quiet: true, socket: "/s" });
  expect(rest).toEqual(["status", "--format", "x"]);
});

test("arguments after -- are left alone", () => {
  expect(parseGlobals(["play", "--", "--json"]).rest).toEqual(["play", "--", "--json"]);
});

test("bad --color is a usage error", () => {
  expect(() => parseGlobals(["--color", "rainbow"])).toThrow(CliError);
  expect(() => parseGlobals(["--socket"])).toThrow(CliError);
});

test("colour honours --color, NO_COLOR, FORCE_COLOR and TTY", () => {
  expect(shouldColor("auto", true, {})).toBe(true);
  expect(shouldColor("auto", false, {})).toBe(false);
  expect(shouldColor("auto", true, { NO_COLOR: "1" })).toBe(false);
  expect(shouldColor("auto", false, { FORCE_COLOR: "1" })).toBe(true);
  expect(shouldColor("auto", true, { TERM: "dumb" })).toBe(false);
  expect(shouldColor("always", false, { NO_COLOR: "1" })).toBe(true);
  expect(shouldColor("never", true, { FORCE_COLOR: "1" })).toBe(false);
});
