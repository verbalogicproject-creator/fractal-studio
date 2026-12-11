# Phase1 native-host checkpoint

Read the shared context current-state.md and plans/phase1-gates.md for current priority and cross-platform status. Phase1 remains open; Phase2 gated. Windows device/hardware checks run on physical Windows, with the earlier VM failure retained.

Linux headless CLAP and optional VST3 hosting probes are implemented for the selected existing private Psy Bass binaries. See docs/native-harness.md, docs/clap-probe-design.md and docs/vst3-probe.md for contracts, build inputs and limits. The VST3 probe uses pinned SDK3.8.0 MIT dependencies, verifies actual component-state mutation/restore and renders identically to the selected CLAP fixture. GUI/live IPC/compensation/independent public plugin/Windows VST3 checks remain pending. No production DAW application exists.

Core prepared Faust graph/parity remains pinned to2.89.2; retain the rejected2.90.8 result. Use OS-local builds, the serialized resource runner and -j1. User pushes; no push or module admission is implied. Documentation maintenance skill is in shared context skills/luna-worker, with coordinator review and milestone/handoff cadence.
