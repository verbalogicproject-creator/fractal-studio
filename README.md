# Fractal DAW

Electron/React desktop workspace and C++20 native audio host, with Linux Phase1 software closeout and Phase2 common contracts implemented. No production DAW application is ready.

Read [AGENTS.md](AGENTS.md), [HANDOFF.md](HANDOFF.md), [Phase2 contracts](docs/phase2-report.md), [Phase 1 execution](docs/phase1.md), and [native harness](docs/native-harness.md). The harness builds generated Faust Kick/Psy Bass/Pro EQ, renders the same graph offline/device playback, and tests absolute-frame scheduling and callback partition independence. [Render comparison](docs/render-comparison.md) uses explicit tolerances.

Keep generated dependencies and builds OS-local. Shared context lives at `../shared-context-and-memory/`; Windows resume instructions are there. The GitHub origin is private. Pushes require explicit owner authorization. No public licence is inferred for privately referenced originals.

A18 now has a connected native composition preview; [run/test guide](docs/composer-preview.md). This remains a partial milestone, not a production DAW.
