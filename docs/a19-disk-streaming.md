# A19 bounded Playlist disk streaming

Open [port 5232](http://127.0.0.1:5232) for the 32-bar Linux arrangement. It
includes FM, Playlist audio routed through numbered FX strips, Space 3D,
a 42-second streamed WAV, and a short texture stretched to 150%. The mix and
isolated streamed WAV are in `~/Downloads/Fractal-A19-Arrangement`.

Long or oversized natural-speed Playlist clips use a fixed stereo read-ahead
ring with a background disk reader. The native callback reads only prepared
memory. Seek and offline rendering wait for read-ahead on their own threads.
The range loop still swaps prepared graphs. The project retains the portable
source WAV. Temporary device-rate PCM is opened before playback and released
with the native graph.

The Linux preview accepts mono or stereo WAVs up to 180 seconds within the
12 MiB per-file input limit. The portable bundle keeps its existing 32 MiB
media budget. Each active native graph supports up to 32 streamed placements
with up to 4 MiB of stereo rings. Short WAVs can still use resident PCM.
Pitch-preserving stretch prepares variants within the resident render bounds.
Sample Synth instruments retain their previous resident limits.

The 42-second stereo fixture passed import, waveform display, source-sample
comparison, range/full export agreement, a late seek and repeated loop.
The collected project reopened into a fresh folder and produced a byte-identical
WAV. The instrumented null-device run reported no disk or loop underruns,
overruns, clipped samples or non-finite values across 467 callbacks.
PulseAudio initialization succeeded. Long-session stress and native Windows
qualification remain open.

The build uses the existing native Composer inputs and the optional
[stretch worklet](a19-playlist-stretch.md).
