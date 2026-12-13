# Milestone 3 — Replace Selected Section

The [section preview](http://127.0.0.1:5269) and
`~/.local/bin/fractal-daw-repaint-studio` open **Signals at Dawn** with the
first alternative applied at bars 17–24. ACE produced two replacements.
The native WAV stayed byte-identical outside the selection. Undo restored
the original, and portable reopen/export passed without ACE. Browser and
sandboxed Desktop audition or apply were exercised.
[Section test guide](docs/music-generation-preview.md#replace-selected-section)

# Milestone 3 — Demucs stem separation

The [stem preview](http://127.0.0.1:5267) and
`~/.local/bin/fractal-daw-stem-studio` open **Signals at Dawn** with the source
clip muted and a separated vocal over Fractal Kick and Psy Bass.
The two- and four-part splits matched source rate and frame count. The
Playlist menu supports audition, selected placement and per-clip mute.
The browser, sandboxed desktop, MCP and offline portable export passed.
[Stem test guide](docs/music-generation-preview.md#split-stems)

# Milestone 3 — ACE vocal song drafts

The [vocal preview](http://127.0.0.1:5265) and
`~/.local/bin/fractal-daw-vocal-studio` open the **Signals at Dawn** demo.
The CUDA vocal profile generated English drafts at 60 and 90 seconds within
the RAM guard. Composer streamed audition; the placed 60-second song reopened
with its lyrics and a byte-identical export without the worker. One undo
removed the clip and its Playlist extension. The owner listening pass covers
sung word accuracy and musical quality. [Test guide](docs/music-generation-preview.md)

# Milestone 3 — Music Generation Studio arrangement preview

The Linux Composer connects the Music Generation dock and live MCP to the
local ACE worker. The fixture walkthrough covers range fit, audition, placement,
one-step undo and worker-offline portable reopen. With the optional planner
off, the direct-to-CUDA DiT profile generated real four- and eight-bar takes
on the RTX 3060 within the RAM guard. The [browser preview](http://127.0.0.1:5263)
and `~/.local/bin/fractal-daw-music-studio` open separate copies of the demo.
The generated mixes are in `~/Downloads/Fractal-Music-Generation-Studio/`.
Read the [test guide and open work](docs/music-generation-preview.md).

# Milestone 2 — Pro Multiband group insert

[Pro Multiband](docs/promultiband-preview.md) is integrated with its original
editor, factory presets, and six native meters. The browser checked a
numbered mixer group, playback, a rejected meter write and bypass rendering.
[Port 5252](http://127.0.0.1:5252) and `~/.local/bin/fractal-daw-milestone2`
open separate copies of the group demo with the insert enabled. See the
[desktop preview and listening guide](docs/desktop-preview.md).

# Milestone 2 — Linux desktop preview

The local Electron package now runs the existing Composer and native host.
New, Open, Open Recent, Save As, WAV export and missing WAV recovery use the
desktop project workflow. See the [build and test guide](docs/desktop-preview.md).
Port 5248 continues to serve the earlier browser preview. The next preview
also includes [streamed media collection and portable archives](docs/a19-disk-streaming.md).
A 190-second source survived a fresh-folder reopen and produced a
byte-identical late-range render. Physical listening remains open.

# Consolidated roadmap — Assets Browser, Mixer menus and audio import

[Port 5248](http://127.0.0.1:5248) runs Assets, Mixer and WAV/AIFF/MP3 import
with explicit Trim or Extend. Port 5244 retains the earlier preview. The registered Codex session still points
to its original preview. See the [browser and Mixer guide](docs/assets-browser.md)
and the [remaining roadmap](../shared-context-and-memory/plans/consolidated-roadmap.md).

# A19 Piano Roll and Automation context actions

[Port 5240](http://127.0.0.1:5240) runs all three batches against a separate copy
of the 5238 project. The existing Codex registration still points to 5234.

- Ctrl/Cmd-click notes to select a group. Right-click a selected note to
  quantize starts to sixteenths, set velocity or length, transpose by an octave,
  or copy the group. Paste on the empty Piano Roll grid to anchor the copied
  rhythm at the clicked tick and pitch.
- Right-click an automation point for exact values, copy/paste and deletion.
  Right-click a segment for Linear, Hold or Reset curve tension. Hold affects
  both axes of a paired curve and shows the exact jump in Playlist previews.
- Right-click an automatable module control to write its base value at the
  transport playhead. The edit preserves the other axis and forks any linked
  repeats. A missing clip is created within the current bar as part of the edit.

54 Linux contracts and a browser and live stdio MCP check passed. A native
one-bar WAV rendered 79,448 frames, with peak 0.951148, to
`~/Downloads/Fractal-Context-Batch-3/Fractal-Automation-Hold.wav`.
Manual listening and Windows qualification remain open.

# A19 Playlist and Channel Rack context actions

[Port 5238](http://127.0.0.1:5238) runs both context-menu batches in a separate
project folder copied from revision 64. Port 5234 still serves the original
MCP session and the existing Codex registration.

- Copy a clip from its own menu, then right-click empty space in a Playlist
  track to paste a linked clip, place an existing pattern, create a one-bar
  pattern, or import a WAV. The New track grid creates a track in the same edit.
- Set loop to selection from a ruler or section menu. It saves a range without
  starting playback. Play song uses the saved range. Disable saved loop clears
  the enabled flag for the next Play.
- Duplicate sound with inserts from a rack name. The new instrument gets its
  own strip, keeps shared buses and returns, and starts without notes. Copy
  and paste settings between the same built-in module and version.

Linux browser and live stdio MCP checks covered clicked timing and track,
WAV import, shared Undo, saved-loop playback and rack duplication and settings.
The eight-bar Break loop took about 15 seconds to prepare under the test
limits. Playback checks used the native null backend. The desktop listening
pass remains open.

# A19 live Composer MCP

[Port 5234](http://127.0.0.1:5234) is the isolated MCP demonstration.
Read the [live setup and coverage](docs/a19-live-mcp.md). Codex is
registered locally as `fractal`. The 5232 arrangement preview remains
separate.

## A19 longer arrangement milestone

The Linux implementation is available at [port 5232](http://127.0.0.1:5232).
The 32-bar demo combines streamed WAV audio, pitch-preserving stretch and
numbered FX routes. See the [implementation and test limits](docs/a19-disk-streaming.md).
The [MCP proposal](docs/mcp-control-proposal.md) is ready for owner discussion.

## A19 FM Synth Pro trial

[Port 5216](http://127.0.0.1:5216) runs the 16-bar demo with two FM Synth Pro
instruments alongside the existing numbered FX strips, Playlist WAVs and
Space 3D return. Read the [FM integration guide](docs/a19-fm-preview.md).
Streaming and pitch-preserving stretch remain the arrangement work.

## A19 Space 3D and longer-arrangement trial

[Port 5214](http://127.0.0.1:5214) runs a 16-bar Intro, Main and Break demo.
The [Space 3D return guide](docs/a19-space-return.md) covers the shared send
and tests. The 5210 audio-clip trial remains separately available. Next
in the longer-arrangement milestone are bounded disk streaming and
pitch-preserving stretch.

## A19 Playlist audio trial

[Port 5210](http://127.0.0.1:5210) is a separate trial with waveform clips routed
through FX 63 and Delay. The [trial guide](docs/a19-playlist-audio.md) describes
import, route, trim, split, fades, and the scoped verification. Current limits include
resident WAV input at its original speed. Continue with bounded
streaming and pitch-preserving stretch.

## A19 mixer trial

The Linux mixer trial on port 5208 includes group buses, pre/post-fader sends,
returns, solo/mute, Pro Filter and Delay. See the [mixer guide and limits](docs/a19-mixer-preview.md).
Owner listening remains open.

The longer-arrangement source build adds eight-bar extension, named sections
that recall a Playlist range, and a rack chooser for Kick and Psy Bass. The
browser check grew the eight-bar demo to 16 bars, saved and reopened a named
range, added an independent Kick, sequenced it and exported WAV. Port 5208
continues to serve the mixer listening demo. Playlist audio clips and audio
editing are the next part of the longer-arrangement milestone.

## A18 Linux composition trial

The Playlist and curve editor preview runs on 5206. The earlier eight-bar
Linux/48 kHz composition trial is available on port 5202. Read the
[composition trial and limits](docs/a18-composition-trial.md). Browser and
instrumented native tests cover pattern variation, Kick/Psy Bass/Sample Synth
with Pro EQ, Kick click WAV, one/two-axis Touch, loop/range export, collected
project reopen and missing-sample recovery. The owner approved the Playlist
refinement and responded positively to the 5206 preview. The recorded feedback
covers the workspace direction. The full A18 workflow and live listening pass
remain open.

Full module admission, production Wavetable and later catalogue, recording
and Windows remain in the approved roadmap. Owner performs every push.
