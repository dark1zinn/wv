#!/usr/bin/env bun
import { main } from "../cli/index.ts";
import { LIBRESPOT_HOOK } from "../tools/librespot.ts";

const argv = process.argv.slice(2);
if (argv[0] === LIBRESPOT_HOOK) {
  // librespot waits for this on every player event: no CLI start-up.
  const { librespotEventHook } = await import("../cli/librespot.ts");
  await librespotEventHook(process.env, argv[1] ?? "");
} else {
  process.exitCode = await main(argv);
}
