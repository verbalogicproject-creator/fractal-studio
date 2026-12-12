# Maintained pilot tools

Run tools/pilots.mjs under the platform bounded-job runner. No acquisition or
module admission is implicit. Paths are arguments, not a machine-specific script.
Existing dependency installation can supply tooling only; Studio app/package
sources are rejected by the editor bundle input allow-list.

From the Fractal workspace, commands are:

```sh
node daw/tools/pilots.mjs verify --inputs INPUTS
node daw/tools/pilots.mjs native --inputs INPUTS --out BUILD_ROOT
node daw/tools/pilots.mjs editors --dependencies NODE_MODULES --out BUILD_ROOT
node daw/tools/pilots.mjs test
node daw/tools/module-lab.mjs BUILD_ROOT/editors/runtime.js BUILD_ROOT/editors
node daw/tools/module-audition.mjs NEW_AUDITION_ROOT BUILD_ROOT/native
```

Native checks bind DSP/definition/generated-header/SDK native bytes and every
architecture/input file in the pinned input manifest. SDK HEAD may advance for
unrelated tools; the actual consumed native bytes must still match the release.
Editor tooling requires esbuild0.28.2 and React/ReactDOM19.3.0. Its receipt records
all bundle input hashes. Changes require explicit pin review, never silent fallback.
Outputs must be outside source repos; use a new output directory for a clean replay.
Native uses -j1 and emits native-receipt.json only after both CTest runs pass.

The lab is still isolated/inaudible; the live desktop connection is subsequent A18
work. This bootstrap does not implement automatic extraction or universal codegen.
