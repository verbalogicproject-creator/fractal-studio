# A19 Space 3D return

The [Linux trial](http://127.0.0.1:5214) is a 16-bar project with Intro, Main
and Break. The Playlist WAV clips go to FX 63. In Mixer, select **Insert 63**
to see its send to **Space return**. Select the return to open **Space 3D**.
Solo the return to hear the wet sound in isolation. Click **Break** in the
Playlist to select bars 13–16. The full mix and separate return WAV are in
`~/Downloads/Fractal-A19-Space-Return`.

A Space 3D instance added to a return starts wet-only. Channel inserts
use the original mix setting. Sync follows project BPM at the insert input
after path compensation. The module's measured zero-frame dry latency
leaves the return's pre-delay and reflections part of the sound. The graph
reserves up to 45 MiB for eight Space 3D instances at the pinned per-instance
budget. This preview appends ten seconds in full WAV export with Space 3D.
Long decay and Freeze can continue past that window.

## Verification

- Rebuilt the standalone trial at `13b8434`. The native contract covered
  partition repeatability, zero-latency dry, freeze, ducking and independent
  dual-instance tails. Five SDK checks and all five donor comparisons
  passed. Maximum absolute error was 1.49e-8 across the comparisons.
- The browser exercised the actual FX send from a Playlist WAV, wet-only
  return, solo, upstream mute, section recall, playback, save and WAV export.
  The saved 16-bar arrangement reopened in another process and produced a
  byte-identical WAV. PulseAudio initialized at 48 kHz.
- The same connected test passed with RealtimeSanitizer and 134 null-device
  callbacks, with zero reported overruns, underruns, clips or non-finite
  values. Allocation and mutex sentinel checks passed. Sustained workloads
  across all supported instances, Windows and owner listening remain open.

Set `-DFRACTAL_SPACE3D_HEADER=<verified ModuleDSP.h>` alongside the
[mixer preview inputs](a19-mixer-preview.md). Generate the header as described
in the [module README](../../instruments-plugins/space3d/README.md). Launch
the composer server with `--space3d` in addition to its existing flags.
