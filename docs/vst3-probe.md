# Phase1 VST3 hosting probe

A headless C++20 engineering probe using the pinned VST3 SDK3.8.0 MIT hosting helpers. It does not create a plugin editor, scan user plugin directories or participate in live audio routing. The initial selected fixture is the existing private Psy Bass0.4.0 Linux VST3; its binary is fingerprinted rather than presumed to match a newer source revision. No independent public compatibility matrix or Windows runtime qualification is claimed.

## Build and run

Use OS-local inputs/builds and the existing serialized Fractal resource runner, one compiler job. Add `-DFRACTAL_VST3_SDK=/absolute/pinned-sdk` to configure. No SDK is downloaded by CMake. `tools/check-vst3-sdk.mjs` requires root9fad9770f2ae8542ab1a548a68c1ad1ac690abe0 and pinned base/cmake/pluginterfaces/public.sdk submodules, verifies clean tracked source and selected MIT notices, and writes `vst3-sdk.json` into the build directory. Existing platform hosting source is compiled unmodified. SDK helper deprecation warnings are retained, not hidden by source edits.

```text
node tools/run-plugin-probe.mjs BUILD/fractal_vst3_probe SELECTED_PLUGIN.vst3 NEW_RESULTS_DIRECTORY [CLASS_ID]
```

The supervisor accepts an explicit plugin file or regular-file .vst3 bundle, hashes every bundle file and preserves logs/receipt. Bundle symlinks require separate admission and are rejected. A plugin may log to stdout; the probe's final JSON line is the receipt. A trailing non-JSON line or nonzero child exit cannot pass. Timeout/crash containment is for this offline child only, not a live plugin sandbox.

## Contract

The SDK Module loader and PlugProvider initialize an explicit selected audio-effect class. Ambiguous factories require a class ID. Host/context/controller lifetimes use scoped cleanup before module unload. Require float32 and at most one stereo main input/one stereo output; declared instruments require an event input and nonzero output. Main thread prepares/activates/deactivates/state-serializes; one worker thread calls setProcessing/process/stop and is joined before deactivation. No GUI createView call.

A prepared two-second48k/128 fixture submits key36 note-on at37, note-off at24037 and one continuous normalized parameter at73. Valid145BPM transport is supplied. Input event/parameter storage is prepared before processing; output event/parameter queues have fixed capacity and report counts/rejections. Host-loop inspection is not allocation/lock profiling or a plugin callback safety certificate.

State streams cap write/seek to1MiB. Save original component state, observe it through the controller, mutate through an actual short processor pass, save/read back mutated component state, restore original, then re-save/read back to verify restoration. A single-component wrapper may accept setComponentState while leaving its parameter cache stale; the probe reloads the saved component state before observing that cache. Controller-only setParamNormalized never substitutes for processor mutation. Unsupported/unobservable state stays explicitly pending.

Reports distinguish event/automation submission, automation observed in serialized state and actual state mutation/restore. Audible sample-accurate automation is not qualified. Latency/tail are reported, not compensated. Restart requests are counted and deferred, not executed. Audio and JSON output are written only after join. Every result retains guiExercised:false and productionQualified:false.

## Linux verification

Coordinator built the selected SDK/host under the resource runner (peak summed build RSS283.6MiB for the first build), corrected stdout receipt parsing and integrated-component state readback, and ran the existing Psy Bass bundle. It processes96000 frames without nonfinite output, observes submitted automation in state, verifies processor mutation/restoration, reports latency0 and tail96000, and records5deferred restart requests. Measurements are fixture observations, not pinned tests or production budgets.

Two native contract tests exercise bad arguments, Unicode missing paths, protected existing output, bad/missing class IDs, explicit class selection, real state mutation/restore and identical repeat renders. Four supervisor tests cover crash/timeout/receipt behavior and bundle hashing. The selected VST3 and CLAP fixture renders compare bit-for-bit over192000 interleaved samples at zero tolerance. This is a useful adapter regression oracle, not broad format/plugin equivalence.

The first parent receipt was deliberately rejected because plugin diagnostic text prevented whole-stdout JSON parsing; its native result also left state restore unverified. Preserve that failed candidate alongside corrected evidence. Final committed replay is recorded by shared context. Human listening, independent public fixtures, editor lifecycle, Windows native build/run, live IPC/recovery, full automation behavior, latency compensation and production profiling remain open Phase1 gates.
