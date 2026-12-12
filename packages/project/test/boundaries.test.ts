import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("portable public entry never imports Node, Studio, UI, engine or another package's sources", async () => {
  const seen = new Set<string>();
  async function walk(path: URL) {
    if (seen.has(path.href)) return; seen.add(path.href);
    const source = await readFile(path, "utf8");
    for (const match of source.matchAll(/(?:from\s*|import\s*)["']([^"']+)["']/g)) {
      const specifier = match[1];
      assert(specifier.startsWith("./"), `nonportable dependency: ${specifier}`);
      await walk(new URL(specifier, path));
    }
  }
  await walk(new URL("../src/index.ts", import.meta.url));
  assert(seen.size >= 8);
});
