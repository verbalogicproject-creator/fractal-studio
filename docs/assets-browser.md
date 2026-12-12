# Test the Assets Browser and Mixer menus

[Open the Linux preview](http://127.0.0.1:5244). It runs a separate copy of the
composition project at revision 64 with native PulseAudio available.

- Open **Assets** in the workspace toolbar. Expand a Drum-Kits folder or
  search by filename. Click a WAV or AIFF to preview it, use Stop preview
  or adjust preview volume. Preview plays up to 15 seconds.
- Open the Channel Rack. Right-click a sample and choose **Import to Channel
  Rack**, or drag the row onto the rack. Either action collects the sample and
  creates a one-shot instrument with the next available numbered FX strip.
  Click a step to sequence it. Undo removes the import in one edit.
- Use **Place in Playlist** to add an audio clip on a new track at the selected
  range or clip start, or at the beginning of the song. Open **Project Media**
  to see collected audio. Save As transfers collected audio with the project.
- Right-click a Mixer strip, effect name, or send. Strip and send resets use
  unity strip gain, centered pan and a 25% send gain. Host bypass keeps effect
  settings and automation, removes the insert from signal processing and
  recomputes path alignment. Structural changes pause the current graph.
  Removing an insert removes its automation axes and cables. Undo restores
  them. Paste settings requires a compatible instance.

The default library root is the DAW workspace's `assets` directory. Pass
`--library-root /absolute/path` to relink this preview on another machine.
FFmpeg is used for audition and AIFF conversion. The existing Playlist WAV
and archive size limits apply. The original library is read-only from the
browser. Project Media continues to work with the library disconnected.

The live MCP tools are `fractal.live.assets.list`,
`fractal.live.assets.import_rack` and `fractal.live.assets.place`.
Mixer edits are available through the shared command registry.

Linux verification covered the actual library, browser audition, right-click,
keyboard and drag-and-drop, rack sequencing, numbered FX, stale revision
rejection, undo, Playlist placement and stdio MCP. A collected project
reopened with an unavailable asset root and produced a byte-identical WAV.
Mixer tests verified native bypass, exact restoration on enable, shared
settings and undo. 55 contract tests passed. Native test playback used the
null backend. Manual listening, sustained playback and Windows remain open.

Listening files are in `~/Downloads/Fractal-Assets-Browser`.
