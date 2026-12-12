# Workflow lab — isolated simulation

Approved design-track prototype (roadmap D1), not the production DAW, engine or MCP server. No sound, plugin loads, model calls or user-song access. Work is in-memory and resets on reload. First-party semantic metadata and capability bindings shown here are prototype contracts, not Phase2 APIs.

Use Node22/npm10+, with dependencies/builds in an OS-local checkout. `npm ci --ignore-scripts`, `npm test`, `npm run build`, `npm run dev` from this directory. Server binds only127.0.0.1:5186. Do not install dependencies in the shared Drive D source.

Journey: choose a playlist clip; select a source and edit steps/notes; repeat a linked clip or make its pattern unique; explicitly clone a sound/FX chain; change mixer route/effect order; arm XY capture, drag the pad, stop and inspect both curves; inspect recent semantic interactions and code/capability references; undo. Recording/readback here is visual simulation, not sample-accurate audio. Defaults are proposals for owner review.

All meaningful app controls register IDs and semantic bindings, including custom note/clip/XY targets. Browser-native chrome is outside app scope. Metadata resolution uses source-relative symbols; no production-source correspondence is implied. No HTTP/MCP call is made by capability display.

Browser journey: start the built preview on127.0.0.1:5186 (`npm exec vite -- preview --host 127.0.0.1 --port 5186 --strictPort`), then `npm run test:browser`. Requires a separately installed compatible Playwright Chromium; set PLAYWRIGHT_CHROMIUM_EXECUTABLE if needed. No browser is downloaded by npm ci. Screenshots/receipt go to .local/browser-* (ignored). Linux heavy checks use the shared resource runner. Tests cover simulation only; actual audio/automation timing, real MCP/source resolver and owner review remain open.

Paired automation now creates its own playlist clip bound to an immutable simulated effect-instance ID and X/Y parameter identities. Select a take, move it, duplicate it independently, choose a recorded point and edit either axis. Source rerouting does not rewrite the take target. Missing Flanger instances are explicit; the pad does not invent an available effect. FX reorder preserves effect IDs, while explicit source/FX cloning creates new ones. Control coverage requires each interactive DOM element's own registration, not a registered ancestor.

## Floating studio desktop

The current visual direction is a shared canvas with separate Playlist, Channel rack, Piano roll, Mixer, Automation and optional Context windows. Drag titlebars, resize from the lower-right grip, or use arrow keys on those handles. Escape cancels an active window drag/resize. Double-click a title to maximize; use titlebar controls or toolbar launchers to restore/close/reopen. Arrange/Compose/Mix presets and Reset window layout recover usable arrangements. Window positions/open state are saved under the versioned browser-local key fractal.workflow.desktop.v1; no song data is persisted. Corrupt/offscreen saved layouts fall back/clamp. Workspace gestures never create musical undo transactions. Closing/minimizing Automation or applying a preset is disabled during capture/preview so performance is not hidden.

Channel faders are undoable simulated level edits, not audible mixer processing; insert selection is distinct from instrument selection. Window layout storage and context controls remain independent from musical state. The piano roll shows a single editable C2 row; other pitches are visual reference rows, not implemented pitch editing. No native audio/backend/MCP work is qualified by this interface.

The browser regression now checks floating-window movement/resizing/cancellation, maximize/restore, close/reopen, saved layout/corrupt data, presets, viewport fitting, faders and the existing complete simulated musical journey. FRACTAL_PROTOTYPE_URL can select a staged preview; default remains http://127.0.0.1:5186/. Chromium source/native Windows and accessibility qualification remain separate.


D2 target correction: a recorded take keeps its exact effect identity when its
source is rerouted. Preview on the current XY pad is disabled if that pad binds
a different/missing effect; an explicit message names the original target.
Route back to restore preview. The take remains editable and is never retargeted
by a routing edit. This is a simulation guard, not native automation delivery.
