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

## Milestone 2 long-media update

Playlist imports now stage WAV, AIFF and MP3 on disk. WAV preserves its
source bytes. FFmpeg decodes AIFF or MP3 to bounded PCM blocks which are
collected as a WAV. The Playlist, Assets placement and MCP inbox share
this path. SHA-256 identifies the collected media. Waveform summaries use
192 bins, with reads scheduled independently of the project command queue.
Native preparation writes device-rate PCM in blocks for the existing
background ring. The one-WAV rack instrument retains its resident limits.

Each Playlist input is limited to 512 MiB and 20 minutes. Prepared PCM is
limited by available storage and a 2 GiB per-graph budget. Portable Save As
uses the streamed `FRACTAL2` format with a 4 GiB total limit. This build
continues to open earlier JSON bundles. It validates archive sizes, media
identities and record boundaries before switching projects. Older previews
require their original JSON bundles. The existing resident stretch path
still applies to short clips.

The Linux test collected a 190-second WAV of 36,480,078 bytes, rendered a
late bar, exported a 36,491,580-byte project bundle, and reopened into a
fresh directory. The late-bar native export matched byte-for-byte. A
late null-device playback check reported zero stream underruns across
three callbacks. A long MP3 decoded to WAV above 32 MiB, and placement
from the Assets Browser passed. The browser and packaged Electron checks
also exercised portable Save As and reopen. The long-media WAV is at
`~/Downloads/Fractal-Desktop-Preview/Fractal-Long-Media-Late-Range.wav`.
Sustained device playback and long-clip stretch remain open.

Playlist **Gain (dB)** applies before the clip feeds its FX strip. Right-click
overlapping audio clips on one lane and choose **Crossfade with…** for
complementary fades. Both fades form one undo step. The Linux browser check
applied −6 dB, measured a 0.50119 peak ratio in the native range render,
then rendered the crossfade and verified byte-identical undo of the combined
edit. The example is `~/Downloads/Fractal-Desktop-Preview/Playlist-Clip-Crossfade.wav`.
