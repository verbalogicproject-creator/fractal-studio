# Phase1 native-host checkpoint

Read shared context current-state.md and plans/phase1-gates.md for current priority and separate Windows/Linux evidence. Phase1 remains open; Phase2 gated. Windows device/hardware checks run on physical Windows; retain the earlier VM listening failure.

Linux prepared/live graph now has a bounded single-producer/single-consumer control queue, explicit late-event accounting, callback partition parity and optional Clang realtime/thread instrumentation. Realtime graph/null-duplex fixtures pass with deliberate malloc/mutex violations detected; ThreadSanitizer graph concurrency and native/WASM regression pass. See docs/native-harness.md. Hardware/plugin callback safety and production budgets remain unqualified.

Linux software MIDI probe uses only its own ALSA ports/queue and verifies actual kernel timestamps plus software frame conversion; it does not yet map to a live audio-device clock. No hardware MIDI or physical recording alignment claim. CLAP editor lifecycle passes the selected public Gain fixture over two sequential instances/four open/resize/close cycles, with no X11 errors or registrations left after plugin destruction; see docs/clap-editor-probe.md. Unsupported private Linux Psy Bass GUI and the first failed public fixture remain negative evidence. Unexercised GUI branches, VST3 editor, Windows and live integrated hosting remain open.

Selected private Psy Bass CLAP/VST3 headless processing/state evidence remains valid (docs/clap-probe-design.md, docs/vst3-probe.md). Core Faust/parity stays pinned to2.89.2; retain rejected2.90.8 evidence. OS-local dependencies/builds, serialized resource runner and -j1. Coordinator owns documentation/context; documentation workers only on explicit owner request. Owner manually operates the two editor workers in independent clones; coordinator reviews/verifies/integrates. User pushes. No production module admission or complete Phase1 qualification is implied.


Solo VST3 editor continuation: docs/vst3-editor-probe.md records the repaired
Linux host, synchronous SDK resize contract, selected public fixture and retained
Cairo/resource/API failures. Original worker submission was not accepted as-is;
owner stopped delegation. Physical mic/input and recording-alignment checks are
owner-deferred, unverified and nonblocking for software implementation (shared
roadmap A10/A11). No complete Phase1 or Windows editor qualification is implied.
