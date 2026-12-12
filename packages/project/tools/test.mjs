import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = new URL("../test/", import.meta.url);
const tests = readdirSync(directory).filter(name => name.endsWith(".test.ts")).sort().map(name => fileURLToPath(new URL(name, directory)));
const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...tests], { stdio: "inherit" });
if (result.error) { console.error(result.error.message); process.exitCode = 1; }
else process.exitCode = result.status ?? 1;
