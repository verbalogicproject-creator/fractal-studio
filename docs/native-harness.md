# Native feasibility harness

This is a private Phase 1 engineering probe, not a DAW application or admitted module SDK. It uses pinned original Creation Studio Kick/Psy Bass/Pro EQ inputs under their existing unresolved public-distribution licence. Never infer MIT for those originals. The preparation script reads committed files with Git; originals remain unchanged. Faust architecture headers are copied unmodified with licence/exception notices. miniaudio 0.11.23 is pinned at f40cf03f80cdb7e741d43e53b7e706e8c1394bcf; preserve its upstream dual public-domain/MIT-0 notice. Builds and generated DSP/dependencies stay OS-local.

## Build on Linux

From Creation Studio, use the existing serialized resource runner for every compile/render/qualification command. Never run concurrently with another heavy task. Example input preparation:

```sh
python3 ../vst-forge/tools/fractal-limited-job.py --memory-mib 1536 --timeout-seconds 180 -- python3 '/run/media/eyaln/Drive D/fractal-DAW/daw/tools/prepare-inputs.py' --studio "$PWD" --faust-root "$HOME/.local" --out "$HOME/.local/share/fractal-daw/phase1/NEW-inputs"
```

The compiler must be Faust 2.89.2. There is another installation at ~/.local/opt/faust using 2.90.8; it is deliberately rejected. A real experiment using 2.90.8 altered the Psy Bass release behavior relative to committed WASM (max error ~0.01625, RMS ~0.00594). Pinning 2.89.2 corrected the fixture mismatch; do not mask it with a relaxed tolerance. No upstream compiler defect is asserted without a minimized independent reproduction.

Configure CMake out of source with `-DCMAKE_BUILD_TYPE=Release -DFRACTAL_INPUTS=/absolute/prepared-inputs`, then build `-j1`. Native GNU compilation uses precise floating point, disabled contraction, disabled strict aliasing for Faust's FTZ type-punning, and wrapping signed arithmetic. Run `node tools/qualify.mjs BUILD INPUTS NEW_RESULTS` through the resource runner. It runs graph/comparator contracts, four-second native renders at 48/44.1 kHz with callback partitions128/511, exact partition comparisons, and committed WASM fixture comparisons. It preserves command output, hashes, source dirtiness, compiler cache hash and limits. Failure returns nonzero and keeps its report.

## Processing contract and limits

One prepared Kick voice + one prepared Psy Bass voice feed stereo Pro EQ. Psy Bass runs its existing 145 BPM sixteenth envelope. This is not the full browser voice allocator, slide/voice-stealing contract, production module packaging or final mixing engine. A stable absolute-frame event list is prepared off-thread; parameter pointers are resolved before processing. Same-timestamp ordering is stable. No events are rounded to a device callback boundary.

A fixed 16-frame internal control grid and small output cache make rendering independent of caller partitions. Scheduled events split that grid at exact frames. Preparing all fixture events in advance allows up to15 frames of internal lookahead; live incoming MIDI and captured-input scheduling are not qualified by this fixture. Distinguish generated and consumed frame positions. Graph state and destruction stay outside the callback, and only fixed arrays and resolved event pointers are used during process. Full allocation/lock/system-call profiling is still pending; inspection alone is not a real-time safety certificate.

The numerical limits 1e-5 maximum sample error / 1e-6 RMS error are provisional checks for this fixture. More automation, modules, durations and configurations must be measured before freezing product policy. No gain matching, time alignment or normalization is applied. Offline process CPU time and render wall time are distinct; results are not phone-core descriptor units or an actual device latency/dropout measurement.

## Audio-device probe

```text
fractal_device list pulseaudio
fractal_device run duplex pulseaudio 48000 128 2 0 0 NEW_OUTPUT_DIRECTORY
```

Arguments after run: mode playback/capture/duplex, explicit backend, rate, requested buffer, total seconds1..15, playback index, capture index, new result directory. -1 selects backend default; list indices are only valid for that enumeration/session. Native Windows backend is `wasapi`; Linux probes include `pulseaudio`, `alsa`, `jack`. The explicit `null` backend can exercise software lifecycle only and cannot qualify a device. Unsupported backends/configurations fail rather than silently falling back. Two start/stop cycles exercise restart; they do not simulate physical disconnection/recovery.

The probe plays the fixture when output is selected. Capture is stereo f32, stored in preallocated memory and written after stopping, without input monitoring/feedback. Device names, requested/callback rate, actual internal periods, frame counts, notifications and callback wall-time overruns are recorded. Those overruns are not dropout counts. No physical round-trip latency, recording compensation, device-loss recovery or performance budget is claimed. PulseAudio monitor capture is not a physical microphone/input test. Only the main-thread report/file writing takes place after callbacks stop.

Windows production-driver selection remains open: the pinned miniaudio backend list lacks ASIO. Native Instruments publishes an ASIO driver for Komplete Audio1/2. WASAPI checks on built-in audio can proceed; Komplete Audio1 production qualification needs actual hardware/driver tests and an ASIO-capable adapter evaluation. PortAudio is a candidate, but its ASIO build needs the separately licensed ASIO SDK; nothing proprietary/GPL is silently admitted.

Sources: [miniaudio manual](https://miniaud.io/docs/manual/index.html), [NI setup](https://www.native-instruments.com/pages/set-up-komplete-audio-1-2-6), [PortAudio ASIO build](https://files.portaudio.com/docs/v19-doxydocs-dev/compile_cmake.html), [Steinberg SDKs](https://www.steinberg.net/developers/).
