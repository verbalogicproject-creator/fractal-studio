# Native composition preview — A18 first integration

This is the first connected preview, not the complete composition milestone.
The new desktop consumes the real Fractal application; pinned native Kick/PsyBass/
ProEQ render the project. Original faces use the SDK bridge and live parameter
commits. Studio pure schedule.ts and grid arithmetic are extracted with provenance;
window/layout behavior is reused from the accepted workflow shell. No prototype
Store or browser audio engine supplies musical state or sound.

## Build and run

Run builds/tests under the platform bounded-job runner, one compiler job:

```sh
node daw/tools/pilots.mjs project --inputs INPUTS --out BUILD_ROOT
node daw/tools/pilots.mjs composer --dependencies NODE_MODULES --out BUILD_ROOT
node daw/tools/pilots.mjs test
node daw/tools/composer-server.mjs --binary BUILD_ROOT/project/fractal_project --assets BUILD_ROOT/composer --data PROJECT_FOLDER --port 5190 --backend pulseaudio
```

Use backend null and an isolated data folder/port for automated checks. Never run
mutating browser checks against the owner's5190 project while they test. The
server acquires a native device only when Play is requested. Physical output,
listening and Windows are separately pending. Other existing screens stay distinct:
5174old Studio;5186silent workflow lab;5187isolated editors.

## Manual test

Open127.0.0.1:5190. Play song starts the8-bar kick/bass project at the beginning.
Open Channel rack; click a source name to select it and open its ORIGINAL face. Change Psy
Bass Filter Cutoff while playing: a completed gesture updates the native graph
without stopping. Open Mixer and bassEQ for Pro EQ. Structural/note/mixer edits
currently pause playback; press Play again to hear the new graph. Open/maximize
windows using the toolbar. Make unique forks notes while sound/mixer/FX stay shared.
Piano roll has84rows and numeric note pitch/start/duration/velocity editing.
Right-click a rack source to open its instrument, piano roll or mixer. Right-click
a clip for linked repeat, Make unique or remove, and a note to edit or delete it.
Right-click empty piano-roll grid space to place a note at the pointer. Shift+F10
opens a focused target’s menu and Escape returns focus.
Save/Ctrl+S writes into the explicit preview project folder; Download/Open archive
allows transfer. Export WAV uses the same graph/schedule as playback, with1s tail.

## Bounds and remaining work

Linux48k, up to64instances/32mixers/16prepared DSP voices per source and200000
prepared events. Each Faust processor retains one voice/history; host ownership
manages the voice pool. Exhaustion and unsupported features refuse before playback.
Live parameter queue4096entries, atomic whole batches; no callback strings/lookup,
allocation/locks/I/O/deletion. Fixed16-frame quantum preserves external partition
independence. Callback outputs have a counted hard full-scale guard; float WAV
retains unclipped mix intent. Measurements are workload-specific, not production
qualification. Desktop CPU is not phone-normalized descriptor CPU.

Samples, full automation capture/Touch, source chooser, full routing/sidechains/
latency/tails and seek/loop/steal/slide qualification still follow. Stored curves
currently use an explicit4-tick grid; full automation is not claimed. UI preview
values move visually; only committed module gestures deliver live. Analysis meters
remain unavailable rather than simulated. Source-reference/semantic coverage and
first-party context selection are incomplete; the adapter records actual edit
transactions in existing recent8 authority. Electron packaging remains later shell
integration; this loopback preview already uses the intended native audio path.

The connected save journey exposed a Phase2 argument-aliasing bug: mixer.add then
insert.add in one batch mutated the earlier envelope and broke replay. applyCommand
now clones arguments before candidate mutation; regression covers replay and input
immutability. Failed disposable test archives are retained, never auto-repaired.

## Kick curve preview

Port 5196 is the isolated Kick curve trial with its own starter project. From the
Channel rack, open Kick. Audition kick renders the waveform and plays the hit.
Switch Pitch and Amp, double-click the plot to add a point, drag a point, or enter
its time, value and bend. Right-click a point to remove it or straighten its next
segment. The guide uses the first bass onset for single-tempo projects. Use
Audition with Psy Bass for up to four seconds of the current composition. A saved
curve edit applies to the Kick instance and is one Undo step. Saved curves select
the curve DSP when the project is prepared. Projects without curve data use the
classic Kick. The browser plays the native audition WAV. It does not synthesize it.

Use the bounded job runner for header preparation and builds. Run
`python3 instruments-plugins/kick/tools/prepare-curves.py --faust FAUST --out HEADER`
from Fractal's workspace, then add `-DFRACTAL_KICK_CURVE_HEADER=HEADER` when
configuring the native build. Start the composer server with `--kick-curves` and
that native binary. Use the standard composer bundle command. Offline comparison
files can be regenerated with `node daw/tools/render-kick-curves.mjs BINARY NEW_DIR`.

Linux validation covered native rendering, strict UI types, 41 shared contracts,
and the isolated browser journey (both auditions, one drag/undo, reload, null
backend callbacks). Curve presets, the sample layer, Windows, the user's listening
review and broader callback qualification remain open.
