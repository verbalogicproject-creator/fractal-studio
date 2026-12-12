# A18 Linux composition trial

The full connected trial runs at `http://127.0.0.1:5202` with a separate session
folder. The seeded eight-bar song includes Kick, Psy Bass, a sampled hat and
lead, Pro EQ, drawn automation and recorded Touch gestures. Port 5200 retains
the earlier composer build.

1. Play song. In the Channel rack, click Kick, Psy Bass, or either sample to
   open its controls. Right-click an eligible module control to open or create
   an automation clip. Choose Touch in the Automation window, play the song
   and move the knob. For the paired Pro EQ clip, drag the band handle in its
   response graph. Undo removes the captured gesture as one edit.
2. Open Kick to shape Pitch/Amp, save/recall a curve preset, or load a click
   WAV. Trim, tune, level and filter the click, and set its envelope attack
   and fade. Audition the resulting hit and export it as WAV. The click
   media is collected with the project. Preset JSON stores the Kick curves
   and synth controls.
3. In Range, choose first and last bars, then loop or export them. The preview
   uses the 4/4 composition grid. Touch capture uses normal song playback.
   Looping plays the prepared range and structural edits pause playback.
4. Save As downloads a bounded `.fractal` bundle containing the session
   journal and its WAVs. Open it from another preview folder or restore an
   exact missing WAV with Project tools → Locate missing WAV. New project
   starts with the instruments and empty steps. Save keeps the current
   session in the server's configured data folder.

The browser trial started a new project, sequenced the four voices, made
a clip unique, changed a lead note, used the module menu to draw automation,
recorded both single-axis and paired Touch, undid/redid the recordings, rendered
a layered Kick, exported an exact frame range, ran the native loop, and moved
the project with its samples. The extracted range matched the corresponding
full-song PCM bytes. The reopened project exported the same WAV, and missing
media was re-linked by content hash. The callback run used Linux's null backend
with RealtimeSanitizer and allocation/mutex negative controls.

Human PulseAudio listening and the owner's full composition trial are the
remaining acceptance steps for this workload. Full module admission, Windows,
production Wavetable and other effects follow their separate gates.


## Playlist and curve editor preview

Open `http://127.0.0.1:5206`. The Playlist shows MIDI notes and actual
automation curves in the clips. Drag the ruler to select bars, then use a
module control's right-click menu to create automation there. Without a
range, the selected pattern determines placement. An overlapping clip for
the same target opens its existing editor. Drag the clip body to move it and
its edges to trim it. Repeat linked makes a shared copy and Make unique
forks its content.

Double-click a clip to open its editor. In Automation, double-click the graph
to add a point, drag a point to edit it, and drag the diamond to bend its
outgoing segment. Snap and Zoom control the grid, and the scale displays the
selected parameter's units. Touch edits the visible clip. Existing projects
keep their linear curves. The piano roll follows window size and keeps its
pitch labels and time ruler aligned.

The disposable browser trial verified range placement, clip editing, curve
and Touch updates, native WAV differences with tension, save/reopen and
piano-roll resizing. Listening WAV and desktop screenshots are in
`~/Downloads/Fractal-Playlist-Automation/`.

The owner responded positively to the 5206 layout after implementation at
`0c8aa30`. The full owner composition and listening trial remains a separate
acceptance step. The [execution roadmap](../../shared-context-and-memory/plans/execution-roadmap.md#evidence-carried-forward-from-a18)
records which baseline requirements this work advances.
