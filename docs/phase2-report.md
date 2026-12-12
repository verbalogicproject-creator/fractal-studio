# Phase2 — Linux contract implementation

Source `3653e0677aae6eae019b737ab6ab802f3a5a612d`; initial model checkpoint
`2f14f79`. Owner instructed Phase2 implementation after the prepared D2 trial;
confirmed copy/variation/automation decisions are retained. This authorizes the
contract phase, not a claim of full workspace interaction approval.

## Delivered

`packages/project` is original independent TypeScript with zero runtime
 dependencies. Its portable public entry has no Node/UI/Studio/engine imports;
Node persistence, source lookup and stdio live under the separate `./node` export.
No production Studio source or third-party module is admitted by this work.
Toolchain lock entries reuse the existing pinned TypeScript7.0.2/Node types26.6.3
resolutions/integrities (Apache-2.0/MIT); OS-specific compiler entries are retained.

- Version1 project:960PPQ integer time, tempo/meter maps, sections/loop/end;
  separate sources, multi-source note patterns, lanes/placements, mixer channels,
  groups/returns/master, ordered independent inserts/sends; inert versioned module
  state and missing resources; portable media identities and automation/cables.
- Single typed command/query/transient-action registry derives schemas/discovery,
  contextual target scopes and MCP inputs. Explicit mixer assignment for sources;
  linked repeats; unique notes sharing sound; separate sound/FX duplication.
- Per-project serialized atomic edits, expected revisions, idempotent retries,
  previews, stable errors/affected-object receipts, undo/redo and notifications.
  Caller snapshots and queued inputs cannot modify authority state.
- Versioned session archives preserve the base/journal and verify deterministic
  replay on reopen, retaining undo/retry authority. Named migrations only;
  malformed/unsupported/oversized/tampered files fail. Saves use an advisory lock,
  expected disk revision, owned temp-file fsync and atomic replacement.
- Cooperative progress/cancel/failure jobs are shared by ProjectService; job and
  workspace actions remain separate from musical edits/history. Late cancellation
  cannot relabel a successful operation as cancelled.
- Semantic definitions/bindings/source references; coverage/uniqueness checks;
  selection/focus/range; active gesture and recent8 human entries with paired
  values, repeats/click/cancel/failure, dropped boundary, stale targets and real
  affected-object transaction links. Agent edits do not populate that ring.
- Off-thread Node source lookup constrains admitted roots/prefixes/revisions and
  pinned bytes; absent/modified/unadmitted sources report unavailable. Inspecting
  metadata performs no source read automatically.
- Early stdio MCP2025-11-25 compatibility adapter: initialize/initialized,
  shared tools/list/call, resource/list/read/subscribe/unsubscribe and notifications.
  Newline frames are bounded1MiB; stdout backpressure is honored. No provider or
  HTTP listener. [Pinned protocol reference](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports).

## Linux evidence

Node22.23.3. `npm run build` passes (strict production TypeScript plus JS and
 declarations). `npm test` passes29/29, zero skips. All heavy checks used the
existing Fractal limited-job runner, two cores/nice+15/one job/RSS watchdog.
The final staged suite's peak summed RSS was333.5MiB; this is a tooling observation,
not module CPU or real-time performance. Raw counters are not audio evidence.

Tests cover note pitch0/61/127 and edits through73/126, timing/velocity, multiple
sources/mixer sharing, linked/independent content, distinct/reordered FX, routing
cycles and parameter cables, competing automation rejection, atomic rollback,
concurrent/stale clients, retry-key reuse, preview, undo/replay, subscriber errors,
job lifecycles, metadata coverage/staleness/history, exact source lookup, real
stdio child processes, split UTF8, oversized frames, and direct/MCP musical parity
followed by archive reopen/replay. A Linux SIGKILL fixture parks after temp-file
fsync/before replacement: existing bytes survive and the recovery lock remains.
It does not establish every crash point or power-loss/filesystem guarantee.

Development tool packages were copied into an isolated temporary OS-local
installation from the existing pinned toolchain. Initial cold offline npm install
failed ENOTCACHED; fresh npm acquisition remains unqualified. Compiler/build and
all actual subprocess checks ran outside the restrictive child-process sandbox
with explicit filesystem/process approval; sandbox EPERM output was not accepted
as a pass. No downloads/spending/native audio/Windows run was performed.

## Replay and safe to test

In an OS-local checkout, install the lock's dev tools using the documented local
cache (a cold cache is an explicit setup failure), then use:

```sh
npm --prefix packages/project test
npm --prefix packages/project run typecheck
npm --prefix packages/project run build
node packages/project/examples/journey.ts
node packages/project/src/mcp.ts
```

Wrap heavy Linux commands in the existing `fractal-limited-job.py` runner. Runtime
tests/demo need only Node22.18+, not npm dependency installation. The demo creates
an isolated temporary archive and previews/creates/saves/reopens/undoes a phrase.
The stdio adapter creates a transient test project unless given an existing
archive and never auto-saves. This is safe for contract testing; no musical app
server/audio has been connected by Phase2. Prototype5186 remains simulated.

## Limits and later work

Windows runtime/path/case/replacement/stdio behavior is unverified; see shared
windows-resume.md. Physical Phase1 input/duplex/alignment and Windows checks stay
deferred. Module parameter eligibility/ranges/state compatibility require actual
Phase3 admission; stored IDs and normalized curves do not establish usable ports.
Engine Read/Touch, pitch delivery, automation overlap modes and actual processing
remain Phase4; the seven-octave roll/menus/rack chooser are Phase5. Media existence,
checksum verification/collection and portable cross-OS projects remain Phase6.
Full Copilot/modern protocol coverage remains Phase8.

Archives are bounded4MiB, batches128commands, undo256entries, journal4096edits.
No silent journal compaction; the host must explicitly start a new history session
from a snapshot if it reaches that limit. Optional recent-context JSON mirroring
is not implemented. Source lookup requires installed, matching, admitted source.
Stale save locks require writer inspection before manual recovery. No universal
plugin compatibility, production audio, GUI or Windows readiness claim.
