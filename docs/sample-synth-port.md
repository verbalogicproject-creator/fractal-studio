# Sample Synth native port: initial feasibility

The current native composition preview remains owner-testable at port5190. Work
on sample processing uses separate inputs/builds and does not replace that server.

Studio's production SampleSynth is TypeScript sample math. Preserve its parameter
identities, zones, velocity layers, sample-rate conversion, Hermite interpolation,
reverse/loop crossfade, AHDSR/sync, filter, release and voice behaviors as the
behavioral reference. Its original face and media map can be adapted to the SDK
bridge; user sample packs are never committed. Selection/preparation is off-thread,
with explicit bounded immutable sample resources shared by independent voices and
retired off-thread. Missing/invalid assets fail clearly and preserve project data.

A local throwaway Faust soundfile/interpolation probe compiled with native Faust
2.90.8 (source commit1a52f7785). It does not prove output equivalence, callback
safety, zones, sample ownership, or complete instrument functionality. The existing
Kick/PsyBass/ProEQ generated artifacts stay pinned to2.89.2; the installed wasm
compiler2.89.2 does not include the C++ backend. The local2.90.8 compiler must be
explicitly pinned for the new candidate, with its headers/library hashes and
native/WASM/audio fixtures verified before integration. Soundfile ABI changed
between these releases: do not mix Soundfile implementations blindly. Generated
sample code and resource adapter must use one compatible, explicitly tested ABI.

Next: build the sample processor and resource owner in an independent candidate;
exercise stereo/mono, sample rate, zones/velocity, loop/reverse, missing/cancel,
voices, partition and callback tests against Studio references before integration.
No SampleSynth readiness, admission or user listening is claimed by this probe.

## Resident WAV preparation

`packages/engine/resident-wav.ts` adapts Studio PCM decoding for the Fractal
control plane. It validates chunk sizes, mono/stereo alignment, sample rate,
file/duration limits, SHA-256 identity and finite float samples. The companion
store collects verified bytes by hash with atomic creation and validates the
checksum on reopen. Concurrent imports of the same file share its stored bytes.
This is the common preparation path for Sample Synth and Kick click layers.
Linux regressions cover stereo PCM, signed 24-bit mono, truncated and nonfinite
inputs, duplicate collection and changed bytes. Next connect the prepared buffers
to the native Faust Soundfile lifetime and add instrument/playback checks.


## Linux composition preview

Preview `http://127.0.0.1:5198` has Kick, Psy Bass, a synthetic sampled hat, and
a pitched synthetic lead. Press Play song or click the instrument name in the
Channel rack. Choose One-shot or Follow note before loading a WAV, then add
notes through the rack or piano roll. The rack uses C4, the default original
pitch. The sample editor exposes root pitch, tuning, trim, reverse, attack,
release and level. Listening WAVs are in `~/Downloads/Fractal-Sample-Synth-Trial/`.

The isolated browser verified both imports, rack notes, reload, native null
backend callbacks, and download of a native stereo 48 kHz WAV. The independent
sample voice and project graph contracts pass. PulseAudio listening, Windows
and sample-specific real-time profiling remain unverified.

One WAV per instrument is supported here. The current archive saves sample
references and expects the content-addressed media folder alongside the session
data. Download project serializes the JSON archive only. Transferable media
bundles, Studio's original editor, zones, layers, loops, filters and full envelope
and sync behavior remain future work.

To rebuild, prepare the pinned header in the sibling Sample Synth repository.
Add `FRACTAL_SAMPLE_HEADER` and `FRACTAL_SAMPLE_FAUST_INCLUDE` to the existing
Linux native build, with the normal `FRACTAL_INPUTS` for the legacy modules.
Build the `fractal_project` and sample/graph contract targets under the normal
bounded runner. Build composer assets with `tools/pilots.mjs composer`. Launch
`tools/composer-server.mjs` with `--samples` and its usual binary, assets and
data arguments. The `--kick-curves` flag also requires the Kick curve header.
