import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultConfig } from "../../src/core/config/load.ts";
import { appliesLive } from "../../src/daemon/config.ts";

const root = resolve(import.meta.dir, "../..");
const read = (path: string) => Bun.file(join(root, path)).text();

function keys(o: object, prefix = ""): string[] {
  return Object.entries(o).flatMap(([k, v]) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? keys(v, `${prefix}${k}.`)
      : [prefix + k],
  );
}

test("docs/configuration.md lists exactly the settings there are, and which need a restart", async () => {
  const rows = [...(await read("docs/configuration.md")).matchAll(/^\| `([a-z_.]+)`\s*\|(.*)$/gm)];
  const documented = new Map(rows.map((m) => [m[1]!, m[2]!.includes("**restart**")]));
  expect([...documented.keys()].sort()).toEqual(keys(defaultConfig).sort());
  for (const [key, restart] of documented)
    expect(`${key} ${restart}`).toBe(`${key} ${!appliesLive(key)}`);
});

test("links between the docs lead somewhere", async () => {
  const broken: string[] = [];
  const files = [
    "README.md",
    ...new Bun.Glob("docs/{*,install/*,integrations/*,adr/*}.md").scanSync(root),
  ];
  for (const file of files) {
    for (const [, target] of (await read(file)).matchAll(
      /\]\((?!https?:|#)([^)#\s]+)(?:#[^)]*)?\)/g,
    ))
      if (!existsSync(join(root, dirname(file), target!))) broken.push(`${file} → ${target}`);
  }
  expect(broken).toEqual([]);
});
