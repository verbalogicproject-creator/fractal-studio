# Phase1 Linux software closeout

Coordinator works solo; no workers unless the owner re-enables them. Read shared current-state.md and plans/phase1-gates.md. Owner A11 defers physical input/duplex/alignment; A12 schedules remaining Windows checks for the next physical Windows boot without blocking Linux progress. Do not start the VM.

Device loss/recovery and actual kernel MIDI-to-audio-callback clock mapping now have reproducible silent software fixtures; see docs/linux-software-closeout.md for commands, matrix, fixture parity policy and measured targets. Direct PulseAudio teardown stalled after endpoint removal; explicit stop-before-uninit passes actual owned sink removal/recreation, with failed receipts retained. No physical unplug or universal driver recovery claim. MIDI uses a disclosed512-frame scheduling lead and a callback frame epoch, not a DAC clock.

Existing selected CLAP/VST3 processing/state/editor evidence remains in docs/clap-editor-probe.md and docs/vst3-editor-probe.md, including rejected fixtures and precise limits. Pinned Faust2.89.2 remains required. Production engine, scanner/isolation/compensation and broad plugin compatibility are later phases. Docs/context maintained directly at meaningful checkpoints. No push; the owner pushes.

Linux software closeout does not imply native Windows qualification or full D2 interaction approval. Preserve the Windows handoff and remaining design review before dependent implementation.
