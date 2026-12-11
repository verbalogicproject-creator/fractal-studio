# Phase 1 CLAP Host Boundary & Probe Design (2026-12-11)

## 1. Scope, Fixture Status, and Explicit Boundaries
- **Implementation**: Standalone C++20 Linux/Windows headless executable ([clap_probe.cpp](../native/clap_probe.cpp), `<clap/clap.h>`, CLAP 1.2.6 headers) hosting **one** explicitly selected external CLAP plugin at **48 kHz / 128 frames**. No copied DSP math.
- **Fixtures**: Existing private Psy Bass CLAP is a candidate Linux fixture only, not full third-party compatibility evidence; the final independent public test plugin remains to be selected and pinned.
- **Deferred / separate**: Coordinator handles building/testing and the separate child-process timeout/crash supervisor. GUI/editor hosting, true latency compensation, live device integration, and production/realtime qualification (`productionQualified: false`) remain pending.

## 2. CLI, Explicit Loading & Platform DSO Audit
- **CLI**: Positional `PLUGIN_PATH NEW_OUTPUT_DIR [PLUGIN_ID]`. Never scans user/system plugin directories or `CLAP_PATH`. Rejects existing/symlink `NEW_OUTPUT_DIR` and non-file `PLUGIN_PATH`.
- **Path & DSO loading**: Canonicalizes `PLUGIN_PATH` before loading.
  - **Linux**: `dlopen(path, RTLD_LOCAL | RTLD_NOW)` and `dlsym(handle, "clap_entry")`.
  - **Windows**: Native wmain UTF-16 arguments converted to UTF-8 for the shared parser, then paths converted to UTF-16 for `LoadLibraryExW(..., LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS)` and `GetProcAddress(..., "clap_entry")`; canonical UTF-8 path passed to `entry->init()`.
- **Validation**: Rejects null/incompatible `clap_entry`, missing factory or function pointers, empty factories, invalid descriptors, or multiple descriptors without explicit `PLUGIN_ID`.

## 3. Thread Identities, Lock-Free Atomics & RT Discipline
- **Thread identities**: Immutable `const std::thread::id mainThreadId` on the process main thread; `thread_local bool g_isAudioThread` toggled exclusively inside the audio worker `std::thread` (no shared mutating thread IDs).
- **Lock-free atomics**: `static_assert(std::atomic<bool>::is_always_lock_free && std::atomic<uint32_t>::is_always_lock_free)`.
- **Audio-thread rules**: Pre-allocated stereo block buffers, full 2-second output vector, and fixed 4-slot event array on main thread before spawning worker. Host code uses fixed prepared buffers without dynamic logging, file I/O or explicit locks in audio callbacks. Plugin allocation/lock behavior has not been profiled; no realtime certificate is claimed.
- **Main-thread pump**: Main thread polls lock-free `callbackReq` while the audio worker runs and invokes `plugin->on_main_thread(plugin)`. RAII `DoneGuard` guarantees pump completion even on audio failure, and `JoinGuard` guarantees `worker.join()` before any deactivation or destruction.

## 4. Lifecycle Sequence & RAII Reverse-Order Cleanup
1. **Load & Entry (`main`)**: `DsoGuard` loads DSO -> validates `clap_entry` -> `EntryGuard` calls `entry->init(utf8Path)`. If `false`, `EntryGuard` skips `deinit()` (`entry.h`) and `DsoGuard` unloads.
2. **Factory & Create (`main`)**: Resolves `clap.plugin-factory`, selects descriptor, checks `instrument` feature. Calls `create_plugin()` with `inCreate = true` and `allowExt = false`; any host callback during `create_plugin` is recorded and fails with `ERR_CONTRACT_VIOLATION`.
3. **Init (`main`)**: Validates all required `clap_plugin_t` pointers, sets `allowExt = true`, calls `plugin->init()`. If `false`, `PluginGuard` skips `deactivate()` and still calls `plugin->destroy()` (`plugin.h`).
4. **Deactivated Inspection (`main & !active`)**:
   - `clap.audio-ports`: requires `<= 1` main stereo input and `== 1` main stereo output (`CLAP_AUDIO_PORT_IS_MAIN`, `channel_count == 2`, `port_type` stereo or null/empty).
   - `clap.note-ports`: if `instrument` feature is advertised, requires >= 1 input note port supporting `CLAP_NOTE_DIALECT_CLAP` (preferred) or `CLAP_NOTE_DIALECT_MIDI`; selects one dialect only.
   - `clap.params`: scans `count`/`get_info`/`get_value` with `std::isfinite` bounds; picks one continuous automatable parameter (excluding `readonly`, `stepped`, `bypass`, `enum`) and computes a bounded distinct target (midpoint or alternate).
   - `clap.gui`: capability query only (`get_preferred_api`); **never** calls `create`/`show`.
5. **Activate & Latency (`main`)**: `plugin->activate(48000.0, 128, 128)`. If `false`, `PluginGuard` skips `deactivate()`. When active, queries `clap.latency::get()` if present.
6. **Audio Processing (`audio` + `main` pump)**: Audio worker calls `start_processing()`; `StopGuard` calls `stop_processing()` ONLY if `start_processing()` succeeded. Processes 750 blocks (`96000` frames = 2 s) of stereo zero input with sorted input events (instrument note-on `key=36, vel=0.5` at sample `37`, note-off at `24037`; param event at `73`). Aborts on `CLAP_PROCESS_ERROR` (discarding output) or non-finite samples; records status histogram (including `SLEEP`, no hot-loop claims).
7. **Post-Join Verify & Deactivate (`main`)**: Joins worker, drains final callback, verifies automated parameter via `get_value()` within `max(1e-5, 1e-4 * span)`, then calls `plugin->deactivate()`.
8. **State Round-Trip (`main & !active`)**: If `clap.state` is present, saves to bounded 1 MiB memory stream supporting partial I/O. If an automatable parameter and `params->flush` exist, mutates via `params->flush()` while inactive, verifies that mutation took effect, calls `state->load()`, and verifies restored `get_value()` within tolerance. Missing params/state leaves capability flags `false`.
9. **Cleanup (`main`)**: Scope exit unwinds strictly in reverse: `plugin->destroy()` -> `entry->deinit()` -> `dlclose`/`FreeLibrary`.
10. **Outputs (`main`, post-join)**: Creates brand-new `NEW_OUTPUT_DIR`; writes `audio.f32` (2 s interleaved `f32le`), `render.json`, `probe.json`, and identical structured JSON on stdout.

## 5. Actual Implemented Host Extension Subset & Limitations
- **Host-advertised (`host->get_extension`)**: **ONLY** `CLAP_EXT_THREAD_CHECK` (`clap.thread-check`). All other host extension queries return `nullptr` and increment `unsupportedHostExtQueries` (no fake `params`/`state`/`gui`/`latency` host tables).
- **Core `clap_host_t` requests**: `request_callback` pumps `on_main_thread`; `request_restart` and `request_process` increment lock-free pending counters (`pendingRestartCount`, `pendingProcessCount`) and are reported as pending, not executed.
- **Output events limitation**: `clap_output_events_t::try_push` rejects all plugin output events with `false` and reports `outputEventsRejected`.

## 6. Exit Codes & Structured Error Conditions
- **Exit `0`**: Core checked subtests pass; missing optional capabilities (`params`, `state`, `latency`, `gui`) remain `false` rather than failing or claiming qualification. Reports `processed`, `paramAutomationExercised`, `stateRestoreExercised`, `latencyReported`, `guiExercised: false`, `pendingRestartCount`, `outputEventsRejected`, `productionQualified: false`.
- **Exit `2` (structured JSON `ok: false`, `errorCode`, `error`)**: Invalid args/endianness/path/existing output dir (`ERR_ARGS`, `ERR_ENDIAN`, `ERR_PLUGIN_PATH`, `ERR_OUTPUT_EXISTS`, `ERR_OUTPUT_DIR`, `ERR_IO`), DSO/entry/factory/selection/lifecycle failures (`ERR_DSO_LOAD`, `ERR_SYMBOL_MISSING`, `ERR_CLAP_VERSION`, `ERR_ENTRY_INIT`, `ERR_FACTORY_MISSING`, `ERR_PLUGIN_SELECT`, `ERR_CREATE_PLUGIN`, `ERR_PLUGIN_INIT`, `ERR_PLUGIN_ACTIVATE`, `ERR_START_PROCESSING`), unsupported audio/note layouts (`ERR_UNSUPPORTED_AUDIO_LAYOUT`, `ERR_UNSUPPORTED_NOTE_LAYOUT`), processing/check failures (`ERR_PROCESS_ERROR`, `ERR_NON_FINITE_AUDIO`, `ERR_PARAM_VERIFY`, `ERR_STATE_ROUNDTRIP`), or `create_plugin` host-callback violations (`ERR_CONTRACT_VIOLATION`).

## Coordinator integration

The implementation run ended permission-blocked after writing its owned files, despite CLI SUCCESS. No worker test success is inferred. Coordinator reviewed all source, added real pre-restore mutation verification, rejected unknown process statuses/silent instrument output, corrected Windows Unicode entry handling and locale-independent JSON, built and ran the selected Linux Psy Bass binary. This is a private existing plugin fixture with an exact binary hash; its historical artifact is not presumed to match the latest source or the new independent module repository.

`tools/run-plugin-probe.mjs` runs the probe as a timeout-bounded child, hashes the selected binary/plugin and preserves stdout/stderr/structured receipt. Two focused tests inject child success, invalid receipts, crash and timeout, then verify the supervisor can run another child. This is offline process containment only; live plugin IPC, recovery, latency compensation and GUI remain pending. No final independent public plugin selection or VST3 hosting is claimed.
