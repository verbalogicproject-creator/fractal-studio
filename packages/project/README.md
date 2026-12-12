# Fractal project contracts

Independent DOM-free TypeScript package. No runtime dependencies, Studio imports,
audio callbacks or prototype state. Node22.18+ can execute sources/tests directly.
Integer musical time uses960 ticks/quarter; MIDI pitches are0..127. Sources,
patterns, placements and mixers have distinct identities. Module state is inert
JSON with explicit identity/version/availability; admission and parameter specs
are Phase3 work. This package does not load a plugin or certify its licence.

Linux tooling: TypeScript7.0.2 and @types/node26.6.3, with OS-local installations.
Run `npm test`, `npm run typecheck`, `npm run build`. Keep dependencies and build
outputs outside shared source checkouts. Offline cache population is a setup
requirement; no network is needed at runtime. Current development checks use the
already installed pinned compiler/type packages copied into an isolated temporary
directory; clean npm acquisition is not yet qualified.

Schema version1 is the first Fractal format, not Studio Song v2. Unknown versions
are rejected until a named migration is registered. Portable media paths are
relative and reject traversal, reserved Windows names and case collisions.
Missing resources preserve identity and state. Resource existence/checksums are
qualified by later media/module services, not inferred from stored availability.
