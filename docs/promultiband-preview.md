# Pro Multiband on a production group

This preview uses Neon's standalone Pro Multiband v0.2.0 port at
`f6a111f866a10d45222ea23a9dd53fadf1a2deeb`, with its original editor,
49 input controls and 11 factory presets. Prepare the pinned Faust 2.90.8
header with the module's `tools/prepare.py` and pass it to CMake as
`FRACTAL_PROMB_HEADER`. Start Composer or the packaged desktop with `--promb`
when using the corresponding native build.

Choose a group in the Mixer, select **Pro Multiband** under **Add effect**,
then click its insert to open the editor. Route the desired channels'
output to the group. The six DSP meters are published from the native graph
through lock-free snapshots and are available during playback. The spectrum
backdrop requires the later analysis feed.

The port's standalone native contract and all five donor WASM parity cases
passed locally. The integrated Linux check routed Kick and Psy Bass through
one group, inserted Pro Multiband in the browser, checked all six meters and
rejected a meter write. The processed and bypassed one-bar WAVs both rendered
79,448 frames. Null-device telemetry showed zero nonfinite, clipped, and
over-budget samples or callbacks across the three sampled callbacks. The
renders are in `~/Downloads/Fractal-Desktop-Preview`. Owner listening and
sustained callback and Windows qualification remain open.
