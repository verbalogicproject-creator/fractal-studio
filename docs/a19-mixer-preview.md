# A19 Mixer preview

Open the Linux composition preview at [port 5208](http://127.0.0.1:5208).
The separate demo includes Kick, Psy Bass, the sampled parts, Pro EQ, Pro
Filter, a Music group and an Echo return with a wet Delay. In Mixer, solo
Echo to hear the return and solo off to hear the full mix. Select Psy Bass to
compare pre-fader and post-fader send taps while changing the channel level.
Select Echo to open Delay, or select Psy Bass to open Pro Filter. Structural
edits stop playback. Start playback again after making routing changes.

The module header shows its assigned FX channel. On an instrument, type a
number from 0 to 63 and press Enter to route it. Channel 0 is Master. An
unused number creates that strip. An effect displays the number of its
owning strip. The Mixer shows plain numbers above the strip names.
Existing projects retain their routing and get numbers from their strip order.

Pre-fader sends tap the post-insert signal before channel gain and pan.
Channel mute silences both taps. Inserts run in order. The merge planner
aligns dry and routed paths, including Pro Filter's seven processing frames.
Delay's musical echo remains part of the sound. For this preview, full WAV
exports include a fixed six-second tail with Delay and a one-second tail
without it. Range WAVs render the selected time interval. Listen to the mix
and return exports in `~/Downloads/Fractal-A19-Mixer`.

## Scoped verification

- 46 TypeScript contract tests and strict composer type-check passed.
- Linux Release and RealtimeSanitizer native graph and resident sample
  contracts passed. Negative allocation and mutex controls tripped the
  sanitizer. The instrumented browser playback covered 121 null-device
  callbacks with zero over-budget callbacks, loop underruns, clipped samples
  or non-finite samples. Peak callback time was 0.772 ms in that run.
- Browser checks covered group routing, wet-solo and mute, pre-fader send,
  both effect editors, live transport, aligned range export and save. The
  preview opened the saved demo in a fresh process and exported identical
  audio. PulseAudio opened at 48 kHz without starting audible playback.
- Owner listening, arbitrary high-feedback tails, sustained multi-instance
  workloads and physical Windows verification remain open.

## Local inputs

The independent private Delay and Pro Filter repositories live under
`instruments-plugins/`. Their READMEs describe reproducible standalone builds.
Take each generated `ModuleDSP.h` from its verified Linux build and configure
the DAW with `-DFRACTAL_DELAY_HEADER=<path>` and
`-DFRACTAL_PRO_FILTER_HEADER=<path>` alongside the existing composer inputs.
CMake checks each generated header against the corresponding artifact pin.
Reuse the composer bundle command from the
[earlier preview](composer-preview.md), then include `--mix-effects` when
launching `tools/composer-server.mjs`. Build and run tests within the shared
Linux job guard. Preserve the original module licence designations and
third-party notices.
