# Phase 1 execution

Native feasibility only; application and SDK expansion remain gated.

1. P1A: reproducible C++20/Faust harness, absolute-frame event scheduler, same graph live/offline, partition tests and render comparison tooling.
2. P1B: replaceable miniaudio probe: selected backend/device, playback/capture/duplex, rate/buffer, restart/recovery with explicit limitations.
3. P1C: native/WASM fixture comparisons, timestamped MIDI and recording alignment.
4. P1D: selected pinned VST3/CLAP hosts/plugins, automation/state/editor/latency and process failure containment.
5. P1E: independent native Windows/Linux evidence, measured workloads and supported backend matrix. Hardware/driver limitations remain open gates, never inferred from VM results.

Use 48 kHz first; qualify 44.1 kHz before POC release. Record source, dependency/compiler hashes, actual commands/results and provisional tolerances. Keep generated inputs/dependencies/builds OS-local. No fast-math. No new sample math outside Faust.

Coordinator owns graph/events/device contracts and integration. Neon high via signed-in agy -p owns only tools/compare-renders.mjs, test/compare-renders.test.mjs, docs/render-comparison.md in its isolated clone. No native builds in workers. Render format: little-endian float32 interleaved samples plus JSON manifest {format:"f32le", sampleRate:48000, channels:2, frames:N, data:"relative-file.f32"}. Comparison takes two manifest paths and explicit max-absolute/RMS error tolerances. No implicit alignment or normalization.

All platform/audio/hosting gates pending at start. Production code admission and public licensing are separate from private feasibility experiments.
