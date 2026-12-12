# A19 Playlist audio

Open the separate [Linux preview](http://127.0.0.1:5210). The demo includes a
short original test WAV split into two clips and routed through Delay on FX 63.

- In Playlist, choose **Import to FX** and then **Import WAV clip**. The WAV
  starts at the selected range or clip position, or at the start of the song.
- Select an audio clip and choose **Clip FX** to route it to an existing Mixer
  strip. Add a strip in the Mixer if you need a new destination.
- Drag a clip to move it or drag its edges to trim. Right-click inside and
  choose **Split here**. The Playlist snap setting applies.
- Set **Fade in** and **Fade out** in milliseconds on the selected clip. Their
  gain ramps apply before the FX strip. Splitting through a fade preserves it.
- To hear just the routed clips, click **Solo Insert 63** in Mixer, then
  **Play song**. The full-mix and isolated WAVs are in
  `~/Downloads/Fractal-A19-Playlist-Audio`.

The same native graph renders playback and export. It mixes audio clips into
the strip before inserts and sends, using the same alignment as local
instruments. WAVs use the existing content-addressed project media store and
are prepared in memory before playback. The current limit is 30 seconds per
WAV, subject to the existing per-file and graph memory bounds. Audio plays at
its original speed. A clip extending across a tempo change may need its edge
adjusted. Streaming and pitch-preserving stretch are later steps.

Browser acceptance verified import, waveform, route to FX 63 with Delay,
reassign to Master, sample-identical split, trim and Undo, solo, save and
export. The saved demo reopened in a fresh process and exported an identical
WAV. The Linux Release graph tests passed. The same browser workflow passed
under RealtimeSanitizer after the allocation and mutex negative checks, with
144 null-device callbacks and zero reported overruns, underruns, clipped or
non-finite samples. PulseAudio initialization succeeded. Owner listening and
long-session qualification remain open. Separate native WAV checks verified
fade-in/out levels, an unchanged middle section, and sample-identical output
after splitting through a fade.

Build the composer with the existing [mixer preview inputs](a19-mixer-preview.md)
including the native resident sample module. The feature uses `--samples`
in `tools/composer-server.mjs`.
