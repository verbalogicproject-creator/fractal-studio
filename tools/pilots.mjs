// Maintained host-side orchestration for the existing two pilots. Run under the
// platform's bounded job runner. Paths are explicit; no downloads/local HEAD use.
import { readFile, mkdir, writeFile, readdir, realpath } from "node:fs/promises";
import { resolve, dirname, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { verifyModule, digest } from "../../module-sdk/tools/verify-module.mjs";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  inputs: { type: "string" }, out: { type: "string" }, dependencies: { type: "string" },
} });
const [operation] = positionals;
if (positionals.length !== 1 || !["verify", "native", "editors", "test", "project", "composer"].includes(operation)) throw new Error("Usage: node daw/tools/pilots.mjs verify|native|editors|test|project|composer [--inputs ROOT] [--out ROOT] [--dependencies NODE_MODULES]");
const pilots = [["pro-eq", "proeq"], ["psybass", "psybass"]];
function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status ?? result.signal})`);
}
async function outputRoot() {
  if (!values.out) throw new Error("Supply an explicit OS-local --out root");
  const out = resolve(values.out);
  // Builds may not become source files or accidentally overwrite a repository.
  for (const repo of ["daw", "module-sdk", "shared-context-and-memory", "instruments-plugins"]) {
    const rel = relative(resolve(workspace, repo), out);
    if (!rel.startsWith("..") && !isAbsolute(rel)) throw new Error("Output must be outside source repositories");
  }
  await mkdir(out, { recursive: true });
  const actual = await realpath(out);
  for (const repo of ["daw", "module-sdk", "shared-context-and-memory", "instruments-plugins"]) {
    const rel = relative(await realpath(resolve(workspace, repo)), actual);
    if (!rel.startsWith("..") && !isAbsolute(rel)) throw new Error("Output symlink enters source repositories");
  }
  return actual;
}
async function verify() {
  if (!values.inputs) throw new Error("Supply the pinned --inputs root; no implicit acquisition");
  const results = [];
  for (const [folder] of pilots) results.push(await verifyModule(resolve(workspace, "instruments-plugins", folder), resolve(workspace, "module-sdk"), resolve(values.inputs)));
  return results;
}
if (operation === "verify") {
  const results = await verify(); console.log(JSON.stringify({ verified: results.map(r => r.moduleId), admitted: false }));
} else if (operation === "native") {
  const verified = await verify(), out = await outputRoot();
  for (const [folder, name] of pilots) {
    const build = resolve(out, "native", name);
    run("cmake", ["-S", resolve(workspace, "instruments-plugins", folder), "-B", build, "-DCMAKE_BUILD_TYPE=Release", `-DFRACTAL_SDK=${resolve(workspace, "module-sdk")}`, `-DFRACTAL_INPUTS=${resolve(values.inputs)}`]);
    run("cmake", ["--build", build, "-j1"]);
    run("ctest", ["--test-dir", build, "--output-on-failure"]);
  }
  await writeFile(resolve(out, "native-receipt.json"), JSON.stringify({ platform: process.platform, operation, verified, admitted: false }, null, 2) + "\n");
} else if (operation === "project") {
  await verify();
  await verifyModule(resolve(workspace, "instruments-plugins/kick"), resolve(workspace, "module-sdk"), resolve(values.inputs));
  const build = resolve(await outputRoot(), "project");
  run("cmake", ["-S", resolve(workspace, "daw"), "-B", build, "-DCMAKE_BUILD_TYPE=Release", `-DFRACTAL_INPUTS=${resolve(values.inputs)}`]);
  run("cmake", ["--build", build, "--target", "fractal_project", "fractal_project_graph_test", "-j1"]);
  run("ctest", ["--test-dir", build, "-R", "^project_graph_contract$", "--output-on-failure"]);
} else if (["editors", "composer"].includes(operation)) {
  if (!values.dependencies) throw new Error("Supply --dependencies NODE_MODULES with pinned esbuild/React; no downloads");
  const dependencies = await realpath(resolve(values.dependencies));
  const require = createRequire(resolve(dependencies, "../package.json"));
  const versions = { esbuild: "0.28.2", react: "19.3.0", "react-dom": "19.3.0" };
  for (const [name, version] of Object.entries(versions)) {
    const pkg = JSON.parse(await readFile(resolve(dependencies, name, "package.json"), "utf8"));
    if (pkg.version !== version) throw new Error(`Expected ${name}@${version}; found ${pkg.version}`);
  }
  const { build } = require(resolve(dependencies, "esbuild"));
  const out = resolve(await outputRoot(), operation === "composer" ? "composer" : "editors"); await mkdir(out, { recursive: true });
  const inputs = {};
  const entries = operation === "composer" ? [[resolve(workspace, "daw/apps/composer/composer.tsx"), "composer"]] : [[resolve(workspace, "module-sdk/editor/faces-runtime.tsx"), "faces-runtime"], [resolve(workspace, "module-sdk/editor/runtime.ts"), "runtime"]];
  for (const [entry, name] of entries) {
    const result = await build({ entryPoints: [entry], bundle: true, format: "esm", jsx: "automatic", outfile: resolve(out, `${name}.js`), nodePaths: [dependencies], metafile: true, plugins: [{ name: "sdk-exports", setup(b) { b.onResolve({ filter: /^@fractal\/module-sdk\/ui\// }, a => ({ path: resolve(workspace, "module-sdk/ui", a.path.slice("@fractal/module-sdk/ui/".length)) })); } }] });
    for (const path of Object.keys(result.metafile.inputs)) {
      const actual = await realpath(resolve(path));
      const permitted = [resolve(workspace, "module-sdk"), ...(operation === "composer" ? [resolve(workspace, "daw"), resolve(workspace, "instruments-plugins/kick"), ...["delay", "pro-filter", "space3d", "fm", "promb"].map(folder => resolve(workspace, "instruments-plugins", folder, "editor"))] : []), ...pilots.map(([folder]) => resolve(workspace, "instruments-plugins", folder, "editor")), dependencies].some(root => { const r = relative(root, actual); return !r.startsWith("..") && !isAbsolute(r); });
      if (!permitted) throw new Error(`Unadmitted editor dependency: ${actual}`);
      inputs[actual] = digest(await readFile(actual));
    }
  }
  await writeFile(resolve(out, "receipt.json"), JSON.stringify({ platform: process.platform, versions, inputs, admitted: false }, null, 2) + "\n");
  if (operation === "composer") await writeFile(resolve(out, "index.html"), await readFile(resolve(workspace, "daw/apps/composer/index.html")));
  console.log(`Built ${operation}: ${out}`);
} else {
  const projectTests = resolve(workspace, "daw/packages/project/test");
  const tests = (await readdir(projectTests)).filter(p => p.endsWith(".test.ts")).sort().map(p => resolve(projectTests, p));
  tests.push(resolve(workspace, "daw/packages/engine/resident-wav.test.ts"), resolve(workspace, "daw/packages/engine/compile-project.test.ts"), resolve(workspace, "module-sdk/test/contracts.test.ts"), resolve(workspace, "module-sdk/integration/application.test.mjs"), resolve(workspace, "module-sdk/integration/faces.test.mjs"), resolve(workspace, "module-sdk/test/input-pins.test.mjs"));
  run(process.execPath, ["--test", "--test-concurrency=1", ...tests]);
}
