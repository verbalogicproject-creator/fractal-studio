import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const [source, output] = process.argv.slice(2);
if (process.argv.length !== 4) throw new Error("Usage: node tools/check-vst3-sdk.mjs SDK_ROOT BUILD_MANIFEST_JSON");
const sdk = fs.realpathSync(source), destination = path.resolve(output), own = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const within = (root, target) => { const r = path.relative(root, target); return !r || r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r); };
if (within(sdk, destination) || within(own, destination)) throw new Error("SDK manifest belongs in an OS-local build directory, outside source");
const pins = {
  ".": "9fad9770f2ae8542ab1a548a68c1ad1ac690abe0",
  base: "3d2e82f8e6bff59c1d8b7a27491a29c2286b5206",
  cmake: "de6e54eeaaab35b7145f5c32c279b5e892146e04",
  pluginterfaces: "31d6eeba6daaa3e2a8bfbe3e7a90ca0b7fbfbc1c",
  "public.sdk": "a3911a4615dabbfdfd9d181ee26b05c70c289a95",
};
const revisions = {}, licences = {};
for (const [relative, expected] of Object.entries(pins)) {
  const dir = path.join(sdk, relative);
  const rev = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  const clean = spawnSync("git", ["-C", dir, "diff", "--quiet", "HEAD"], { encoding: "utf8" });
  if (rev.status !== 0 || rev.stdout.trim() !== expected || clean.status !== 0) throw new Error(`SDK revision/cleanliness mismatch: ${relative}`);
  revisions[relative] = expected;
  if (relative !== "cmake") {
    const file = path.join(dir, "LICENSE.txt"), data = fs.readFileSync(file);
    if (!data.toString("utf8").includes("MIT License")) throw new Error(`Expected selected SDK MIT notice: ${relative}`);
    licences[relative] = { name: "MIT", sha256: createHash("sha256").update(data).digest("hex") };
  }
}
fs.writeFileSync(destination, JSON.stringify({ kind: "selected-vst3-sdk-provenance", sdk, version: "3.8.0", revisions, licences,
  note: "Existing OS-local SDK; no network download or vendor-source modification. Only selected hosting dependencies are qualified. This does not license an external plugin." }, null, 2) + "\n");
console.log("Verified pinned VST3 SDK3.8.0 hosting dependencies");
