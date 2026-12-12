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
directory; clean npm acquisition is not yet qualified. The lock records the
existing Studio toolchain's exact package resolutions/integrities, including
platform compiler packages; it does not introduce a Studio runtime dependency.

Schema version1 is the first Fractal format, not Studio Song v2. Unknown versions
are rejected until a named migration is registered. Portable media paths are
relative and reject traversal, reserved Windows names and case collisions.
Missing resources preserve identity and state. Resource existence/checksums are
qualified by later media/module services, not inferred from stored availability.

`src/index.ts` is the portable project/application/context entry point. Node
persistence, source lookup and the stdio adapter use the separate `./node` export.
The command and query registry produces discovery schemas, target action scopes
and the adapter's schemas. Adapters receive one `ProjectService`; instantiate only
one `Application` authority per open project. Changes are per-project serialized
atomic batches with explicit revision and retry keys. An intentional batch is one
undo transaction. Returned snapshots/receipts cannot mutate application state.

Linked placement copies keep the same content ID. Make unique allocates explicit
content/note IDs and retains source/mixer sharing. Duplicate sound clones the
source, channel and ordered inserts with explicit IDs, preserves shared returns,
copies incoming/internal modulation and creates no new outgoing cables to other
instances. It neither copies notes nor silently reassigns them. Source creation
requires a mixer ID; the future chooser's default is not decided here.

Session archives include the base project and deterministic transaction journal.
Reopen verifies replay against the saved snapshot and restores undo/retry keys.
Limits are explicit:4MiB archive,4096 journal transactions,256 undo entries,
128 commands/batch. There is no silent journal compaction or discarded retry
history; a host can explicitly start a new `Application(snapshot)` checkpoint
when it intentionally starts a new history session. Reopen alone retains history.
Save checks expected on-disk revision, takes an exclusive advisory lock, fsyncs
its own temporary file and atomically replaces the destination. Directory fsync
is reported separately. After process death, inspect live writers before manually
recovering a stale lock/temp file; never automatically discard it. Windows native
replacement, path/case and process behavior remain unverified.

Semantic metadata keeps definitions, runtime targets and pinned source references
separate. Coverage checks reject missing/unbound/duplicate identities. Selection,
focus/range, active gesture and the recent8 human gestures are transient context,
separate from musical undo and automation. XY values are captured together.
Successful gestures require a real affected-object transaction from an admitted
control action. Click/cancel/failure entries are explicit; agent edits do not
populate the human ring. Applied engine values are unavailable in this phase.
Source lookup requires host-admitted repository roots/path prefixes and exact
revision/file bytes; inspecting metadata never reads a source file automatically.

The stdio test adapter pins MCP2025-11-25 compatibility. Run `node src/mcp.ts`
for an ephemeral project, or pass one existing session archive. It never auto-saves.
It supports initialize/initialized, tools/list/call, resources/list/read and
subscribe/unsubscribe. Persistent edits and read queries use the shared registry;
resource notifications cover both musical edits and transient context updates.
Input is newline-delimited JSON-RPC, bounded to1MiB/frame with stdout backpressure.
This is the early adapter subset; full Copilot, transports, jobs/tools and current
protocol-version coverage remain Phase8 work.

Safe contract demonstration: `node examples/journey.ts` creates an isolated
temporary session, previews/creates/saves/reopens a phrase and undoes it. This is
not an audio or GUI demonstration. No production editor, engine delivery, plugin
admission, media collection, recording or Windows readiness is claimed.
