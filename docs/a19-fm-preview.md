# A19 FM Synth Pro preview

Open [port 5216](http://127.0.0.1:5216) and choose **FM Synth Pro** in the
Channel Rack. Use the preset strip in its editor to load the 60 factory
presets. The existing FX selector routes it to a numbered strip. The demo
uses Glass bell and 80s Balladry. Its rendered mix is in
`~/Downloads/Fractal-A19-FM`.

The DAW incorporates Neon host commit `d381931`, FM module `fa8b529` and SDK
preset bridge `82d748e`. Each instance has eight native voices and one
post-sum stereo chorus. A stolen or same-frame reused voice receives one
low gate sample before retriggering. New FM strips start at 0.4 linear gain
to leave headroom when presets replace the module level.

The v0.1.0 Glass bell and v0.2.0 80s Balladry fixtures matched the standalone
renders sample for sample under the same input and gain. The browser verified
both presets, independent instances, FX 63 routing, a shared reverb send,
save/reopen and export. The 16-bar mix peaked at 0.867 with fresh-process
reopen producing a byte-identical WAV. The same browser workload passed with
RealtimeSanitizer, 142 callbacks on the null backend, and zero reported
overruns, underruns, clips or non-finite samples. The release and
instrumented graph tests, strict types and 49 contract tests also passed.
Owner listening, sustained load and Windows verification remain open.

Use the verified FM `ModuleDSP.h` as `-DFRACTAL_FM_HEADER=<path>` alongside
the [Space 3D build inputs](a19-space-return.md). Start the composer with
`--fm` in addition to the existing preview flags.
