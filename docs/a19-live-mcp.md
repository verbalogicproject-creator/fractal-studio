# Live Composer MCP

The [MCP preview](http://127.0.0.1:5234) has a separate project folder and
an example Break with an FM instrument on FX 12. The local Codex client is
registered with the stdio server name `fractal`. Start a new Codex session
to load the registration. The active Composer owns the project state.

Try a request like **“Look at my selected range, tell me which clips and FX
it uses, then export it so I can listen.”** Use the Composer's **Disconnect
MCP** button to revoke the attachment. **Connect MCP** creates a new local
credential, so start a fresh client session after reconnecting.

## What the client can do

- Read the project, playback, selection, available actions, numbered mixer
  strips, current module definitions and factory presets. Resolve positions
  in bars and beats. Subscribe to project and context changes.
- Preview and apply the same revisioned command batches as Composer.
  Edit notes, clips, fades, stretch, sections and automation. Add and route
  instruments and effects, change parameters, recall supported factory
  presets, and use shared Undo and Redo.
- Play, stop, seek, loop, and export a full song or selected range. The WAV
  reply includes its path and the native renderer's peak and frame count.
- Save, create, reopen or collect projects. Import a Playlist WAV and open a
  collected bundle from the active preview's `media-inbox` folder.
  Supply `laneId` with `fractal.live.media.import` to place a WAV on an existing track.

Use `fractal.execute` with `loop.set` to save a loop, `pattern.add` and
`placement.add` to create and place a pattern as one edit, or
`source.duplicate_sound` and `source.settings.apply` for rack actions.
A transport Play without an explicit tick starts at the saved loop when enabled.
An explicit tick plays from that position. Both use the same native renderer.

The newer build also accepts `pattern.notes.edit` and `pattern.notes.add` to
apply whole note groups, and an outgoing `interpolation: "hold"` on
`automation.points`. Call `fractal.live.automation.point_at_playhead` to write one
module parameter's base value into the clip at the current transport position.
That action creates a clip or forks a linked placement when needed, in one
undo step.

The first joined test extended Break, created an FM part on FX 12, added
filter automation and exported the selection. The agent's edit appeared in
the browser, GUI Undo removed it, and an agent read picked up a later GUI
note edit. Two real stdio clients also exercised a stale edit, resource
notifications, disconnect and reconnect. Separate checks exercised WAV
import, project switching, and reopening a collected bundle. Native
playback in those checks used the Linux null backend. The example WAV is in
`~/Downloads/Fractal-A19-MCP`.

Live channel meters and spectrum inspection, recording, external plug-in
editors, full DAW action coverage and Streamable HTTP remain open.

## Local setup

Build and start Composer with its normal native inputs and include `--mcp`.
It writes a private `mcp-session.json` descriptor in the configured project
folder. Start a standard MCP client against the proxy with that descriptor.

```bash
codex mcp add fractal -- node '/path/to/fractal-DAW/daw/tools/fractal-mcp.ts' \
  --session '/path/to/project-folder/mcp-session.json'
```

The stdio proxy attaches through an authenticated loopback endpoint.
Composer serializes edits, saves, transport, and native exports across the
GUI and clients. Keep the session descriptor private. Keep audio assets
and exported WAVs out of Git.
