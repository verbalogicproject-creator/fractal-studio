# Test the Assets Browser and Mixer menus

[Open the current Linux preview](http://127.0.0.1:5248). It runs a separate
composition copy with native PulseAudio available. The earlier Assets and
Mixer preview remains on [port 5244](http://127.0.0.1:5244).

- Open **Assets** in the workspace toolbar. Expand a Drum-Kits folder or
  search by filename. Click a WAV, AIFF or MP3 to preview it, use Stop preview
  or adjust preview volume. Preview plays up to 15 seconds.
- Open the Channel Rack. Right-click a sample and choose **Import to Channel
  Rack**, or drag the row onto the rack. Either action collects the sample and
  creates a one-shot instrument with the next available numbered FX strip.
  Click a step to sequence it. Undo removes the import in one edit.
- Use **Place in Playlist** to add an audio clip on a new track at the selected
  range or clip start, or at the beginning of the song. Open **Project Media**
  to see collected audio. Save As transfers collected audio with the project.
  The rack and Playlist file pickers accept the same formats. An import past
  the arrangement end opens a choice to extend to the next bar boundary or
  trim the clip. Cancel leaves the project and collected media untouched.
- Right-click an asset and choose **Analyse tempo and key**. The status bar
  shows estimates from the first 15 seconds, or the full file when shorter.
  Analysis does not apply tempo or stretch to the clip.
- Right-click a Mixer strip, effect name, or send. Strip and send resets use
  unity strip gain, centered pan and a 25% send gain. Host bypass keeps effect
  settings and automation, removes the insert from signal processing and
  recomputes path alignment. Structural changes pause the current graph.
  Removing an insert removes its automation axes and cables. Undo restores
  them. Paste settings requires a compatible instance.

The default library root is the DAW workspace's `assets` directory. Pass
`--library-root /absolute/path` to relink this preview on another machine.
FFmpeg is used for audition and AIFF/MP3 conversion. The existing Playlist WAV
and archive size limits apply. The original library is read-only from the
browser. Project Media continues to work with the library disconnected.

The live MCP tools are `fractal.live.assets.list`,
`fractal.live.assets.import_rack`, `fractal.live.assets.place` and
`fractal.live.assets.analyse`.
Mixer edits are available through the shared command registry.

Linux verification covered the actual library, browser audition during
null-device playback, right-click,
keyboard and drag-and-drop, rack sequencing, numbered FX, stale revision
rejection, undo, Playlist placement and stdio MCP. A collected project
reopened with an unavailable asset root and produced a byte-identical WAV.
Mixer tests verified native bypass, exact restoration on enable, shared
settings and undo. 55 contract tests passed. The file pickers collected MP3 as PCM, and Cancel, Trim, Extend and Undo
passed in the browser. Tempo/key analysis recovered 145 BPM and C major in
a synthetic fixture and was verified from the browser and stdio MCP.
Manual listening, sustained playback and Windows remain open.

Listening files are in `~/Downloads/Fractal-Assets-Browser`.
