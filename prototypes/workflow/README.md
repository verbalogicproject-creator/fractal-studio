# Workflow lab — isolated simulation

Approved design-track prototype (roadmap D1), not the production DAW, engine or MCP server. No sound, plugin loads, model calls or user-song access. Work is in-memory and resets on reload. First-party semantic metadata and capability bindings shown here are prototype contracts, not Phase2 APIs.

Use Node22/npm10+, with dependencies/builds in an OS-local checkout. `npm ci --ignore-scripts`, `npm test`, `npm run build`, `npm run dev` from this directory. Server binds only127.0.0.1:5186. Do not install dependencies in the shared Drive D source.

Journey: choose a playlist clip; select a source and edit steps/notes; repeat a linked clip or make its pattern unique; explicitly clone a sound/FX chain; change mixer route/effect order; arm XY capture, drag the pad, stop and inspect both curves; inspect recent semantic interactions and code/capability references; undo. Recording/readback here is visual simulation, not sample-accurate audio. Defaults are proposals for owner review.

All meaningful app controls register IDs and semantic bindings, including custom note/clip/XY targets. Browser-native chrome is outside app scope. Metadata resolution uses source-relative symbols; no production-source correspondence is implied. No HTTP/MCP call is made by capability display.
