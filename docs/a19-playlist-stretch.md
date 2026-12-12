# A19 pitch-preserving Playlist stretch

Open [port 5218](http://127.0.0.1:5218) and select a WAV clip. Set **Stretch (%)**
to change its length while retaining the source pitch. The control changes
duration, trim offsets and fade ranges together in one undo step. The source
WAV stays in the collected project, and the clip keeps its numbered FX route.
The demo stretches the second Break texture to 150%. Its render is in
`~/Downloads/Fractal-A19-Stretch`.

The same prepared PCM is used for playback and export. Stretch runs in the
control plane before the native graph starts. The browser acceptance stretched
a 1 kHz fixture to 150% through an FX strip and measured 1000.49 Hz in the
native WAV, with repeatable export and successful null-device playback.
This preview prepares resident WAV assets within their existing size and
duration limits. Bounded disk streaming is the remaining arrangement work.

## Dependency and attribution

Pass `--stretch-worklet <path-to-SignalsmithStretch.js>` at composer launch.
The host verifies the SHA-256 pin for the locally installed
`signalsmith-stretch` 1.3.2 worklet. Use the package installed for Creation
Studio or its verified equivalent.

The synchronous adapter is adapted from private Creation Studio
`packages/synth/src/engine/stretch.ts` with its original private-use
designation, LicenseRef-Creation-Studio-Original. Signalsmith Stretch
1.3.2 is by Geraint Luff and declared MIT in its package metadata.
Its source is at <https://signalsmith-audio.co.uk/code/stretch.git>.
The package ships the JS/WASM worklet and has no separate licence file.
The host applies two synchronous startup substitutions to its JS glue.
The embedded WASM is used unchanged.
