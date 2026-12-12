# Linux Phase1 software closeout

This is feasibility evidence for the selected graph, software MIDI and silent virtual devices. Physical Windows and input qualification are separate owner-deferred follow-ups. It is not a production recording, plugin compatibility or dropout certificate.

## Reproduce

Configure the existing pinned inputs normally, build with the resource runner and `-j1`, then run through that runner:

```text
python3 tools/qualify-linux-closeout.py BUILD NEW_RESULTS_DIRECTORY
```

The qualifier preserves commands, binary/cache hashes, source revision/dirtiness, raw results and failures. It runs graph/audio-clock contracts, live timestamp mapping at both rates, three four-second offline workloads per rate, short Null duplex callbacks and actual owned PipeWire sink removal/recreation. It emits no sound. Dependencies are existing ALSA development files and PipeWire CLI tools; nothing is installed automatically.

`fractal_live_midi_probe RATE NEW_RESULTS_DIRECTORY` timestamps 16 note events through its own non-exported ALSA ports/queue, calibrates the queue against CLOCK_MONOTONIC and maps to an audio callback's absolute frame epoch. The callback publishes a bounded atomic snapshot; it performs no metadata/log file work. One producer sends resolved handles through the existing SPSC queue. A new device generation gets a new clock after callback stop/join; stale generations and invalid arithmetic/rates are rejected. Contract tests cover arithmetic, bounds and concurrent snapshot consistency.

The epoch is the application's submitted frame clock, **not a DAC timestamp**. A disclosed512-frame scheduling lead is10.67ms at48k and11.61ms at44.1k, before other latency. The qualifier checks zero rejected/late events and bit-exact actual callback capture versus offline replay at the mapped frames. Callback scheduling drift and the queue calibration bracket are reported; the bracket is not a bound on kernel timer quantization/systematic error. Long-term clock drift, external MIDI and physical latency remain unqualified. Absolute nanoseconds require an integer-preserving JSON reader.

`qualify-device-recovery.py` creates a uniquely named silent low-priority sink, waits for callbacks, removes that exact owned ID/serial, verifies selected endpoint disappearance, recreates it and verifies resumed callbacks after off-callback reinitialization. It preserves default routing and removes only its own endpoint. Polling and notifications are distinct; success requires actual disappearance, not just stop/start. Direct `ma_device_uninit` initially stalled after removal; explicit public `ma_device_stop` before teardown passes this fixture. Failed receipts are retained. A bounded external process timeout remains necessary: a broken driver must not hang the eventual GUI. This probe is not the production recovery service or proof every driver can stop safely.

## Selected libraries and supported matrix

The feasibility device adapter is pinned miniaudio0.11.23, replaceable behind the future device contract. Native CLAP headers and VST3 SDK3.8.0 host probes qualify selected fixtures; production scanning, isolation/IPC, compensation and broad plugin compatibility remain Phases4/7. Existing private plugins and the public GUI dependency are test fixtures, not admitted shipping modules.

| Route | Current evidence / support boundary |
| --- | --- |
| Linux PulseAudio over PipeWire | Playback and monitor duplex functional; owned virtual endpoint loss/recovery passes. Physical input/unplug remains unverified. Selected development route. |
| Linux ALSA MIDI | Private kernel timestamps mapped to running Null-device callback clock; no external controller or physical clock claim. |
| Linux direct ALSA / JACK audio | Probe accepts explicit backend; neither is qualified/supported for release by these results. No silent fallback. |
| Null audio | Software tests only; never a hardware route. |
| Windows WASAPI built-in | Earlier physical48k playback passed owner listening;44.1k mechanical only. New source/plugin/editor/live MIDI/recovery awaits next physical Windows boot. |
| Komplete Audio1 / ASIO | Hardware/driver follow-up. miniaudio0.11.23 has no ASIO backend; a separately audited adapter is required before ASIO support is offered. |

48k is the development target.44.1k is checked on these software fixtures and must receive remaining platform/listening qualification before POC release. No universal backend, buffer size or production-driver promise follows from the matrix.

## Parity policy v1 and measured targets

For the pinned prepared Kick + Psy Bass + default Pro EQ fixture, native/WASM comparison uses maximum absolute sample error <=1e-5 and RMS error <=1e-6. Same-build offline/callback partition and mapped-live replay require bit identity. Compare equal rate/channels/frame count and original samples: no time shift, gain normalization or automatic tolerance adjustment. Preserve source/input/toolchain hashes; a new fixture, DSP/compiler change or tolerance change needs explicit reviewed evidence. These are frozen **fixture policy v1** limits; expanded module/voice/automation policy belongs to its measured workloads.

Feasibility targets for this workload on the recorded development PC: three four-second offline renders at each rate must each consume <=25% process CPU/audio duration; short Null duplex runs must have zero nonfinite/overflow samples and zero measured callbacks exceeding their own frame duration. Requested128-frame periods are2.667ms/2.902ms at48/44.1k. Preserve actual measurements instead of pinning measured values in tests. The25% budget is a scoped feasibility acceptance target, not a polyphony promise or phone-core descriptor unit. Report worst callback, count, platform and build; over-budget counters are not dropouts. Sustained stress/latency/production budgets remain Phase4 qualification. Sanitized builds are for safety checks, never performance measurements.
