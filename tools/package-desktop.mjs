// Assemble a private Linux preview from the existing verified build outputs.
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../..", import.meta.url));
const { values } = parseArgs({ options: {
  electron: { type: "string" }, binary: { type: "string" }, assets: { type: "string" }, out: { type: "string" },
} });
if (process.platform !== "linux" || !values.electron || !values.binary || !values.assets || !values.out) {
  throw new Error("Usage on Linux: node tools/package-desktop.mjs --electron DIST --binary NATIVE_HOST --assets COMPOSER --out NEW_DIR");
}
const parent = await realpath(dirname(resolve(values.out)));
const relation = relative(await realpath(workspace), parent);
if (!isAbsolute(relation) && relation.split(/[\\/]/)[0] !== "..") {
  throw new Error("Package outside the Fractal workspace.");
}
const output = join(parent, basename(values.out));
const electron = resolve(values.electron);
const { version, devDependencies } = JSON.parse(await readFile(join(workspace, "daw/apps/desktop/package.json"), "utf8"));
if ((await readFile(join(electron, "version"), "utf8")).trim() !== devDependencies.electron) {
  throw new Error(`Expected Electron ${devDependencies.electron}.`);
}
const stage = await mkdtemp(join(parent, ".fractal-package-"));
const app = join(stage, "resources/app");
async function copy(source, target = source, filter) {
  const destination = join(app, target);
  await mkdir(dirname(destination), { recursive: true });
  await cp(join(workspace, source), destination, { recursive: true, filter });
}
try {
  await cp(electron, stage, { recursive: true, verbatimSymlinks: true,
    filter: path => basename(path) !== "app" && basename(path) !== "chrome-sandbox.original" });
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "package.json"), JSON.stringify({ name: "fractal-daw", version, private: true, type: "module", main: "daw/apps/desktop/main.cjs" }));
  for (const file of ["main.cjs", "preload.cjs"]) await copy("daw/apps/desktop/" + file);
  for (const file of ["composer-server.mjs", "composer-assets.mjs", "composer-music.mjs", "music-take-worker.mjs", "music-repaint.mjs", "ace-arrangement.py", "demucs-stems.py", "composer-mcp-bridge.ts", "asset-analysis-worker.mjs", "fractal-mcp.ts"]) await copy("daw/tools/" + file);
  await copy("daw/packages/engine", undefined, path => !path.endsWith(".test.ts"));
  await copy("daw/packages/project/src");
  await copy("module-sdk/src");
  for (const module of ["kick", "psybass", "pro-eq", "sample-synth", "delay", "pro-filter", "space3d", "fm", "promb"]) {
    const path = "instruments-plugins/" + module;
    for (const file of ["definition.json", "THIRD_PARTY.md"]) await copy(path + "/" + file);
  }
  await copy("instruments-plugins/kick/curve-state.ts");
  for (const module of ["fm", "promb"]) await copy("instruments-plugins/" + module + "/presets");
  await mkdir(join(app, "daw/runtime/composer"), { recursive: true });
  await cp(resolve(values.binary), join(app, "daw/runtime/fractal_project"));
  for (const file of ["index.html", "composer.js", "composer.css", "receipt.json"]) {
    await cp(resolve(values.assets, file), join(app, "daw/runtime/composer", file));
  }
  await rename(join(stage, "electron"), join(stage, "fractal-daw"));
  await mkdir(output); // Refuse an existing destination.
  await rename(stage, output);
  console.log(join(output, "fractal-daw"));
} finally { await rm(stage, { recursive: true, force: true }); }
