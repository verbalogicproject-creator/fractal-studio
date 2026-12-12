# Phase 1 execution

Native feasibility only; application and SDK expansion remain gated.

1. P1A: reproducible C++20/Faust harness, absolute-frame event scheduler, same graph live/offline, partition tests and render comparison tooling.
2. P1B: replaceable miniaudio probe: selected backend/device, playback/capture/duplex, rate/buffer, restart/recovery with explicit limitations.
3. P1C: native/WASM fixture comparisons, timestamped MIDI and recording alignment.
4. P1D: selected pinned VST3/CLAP hosts/plugins, automation/state/editor/latency and process failure containment.
5. P1E: independent native Windows/Linux evidence, measured workloads and supported backend matrix. Hardware/driver limitations remain open gates, never inferred from VM results.

Use 48 kHz first; qualify 44.1 kHz before POC release. Record source, dependency/compiler hashes, actual commands/results and provisional tolerances. Keep generated inputs/dependencies/builds OS-local. No fast-math. No new sample math outside Faust.

Coordinator implements/reviews/documents solo under owner A10. No worker tasks or model trials. Reuse the pinned harness and retain separate OS evidence. See [Linux closeout](linux-software-closeout.md) for software loss/recovery, mapped live MIDI, selected backend matrix, fixture parity policy and measured feasibility targets. A11 defers physical recording input; A12 moves Windows work to the next physical Windows boot without blocking Linux progress. Never mark deferred tests passed.

Initial gates were pending; current status is in the shared context. Production code admission and public licensing are separate from private feasibility experiments.
