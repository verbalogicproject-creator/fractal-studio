# Natural-language control of Fractal DAW

Give the agent access to the same live project and actions as the Composer.
An agent edit should immediately appear in the GUI, and a GUI edit should
appear in the agent's next read. The user should be able to Undo an agent's
musical edit like any other edit.

## Transport

Start with the existing stdio MCP adapter and connect it to the running
Composer's application session. Keep the existing JSON-RPC client surface.
Use a loopback bridge only as needed to reach the running Composer, with
explicit session attachment and authenticated local requests. The Composer
continues to own the active project and native transport.

Add Streamable HTTP if a supported client needs to connect directly to an
already-running service. MCP standardizes stdio and Streamable HTTP.
Streamable HTTP can use Server-Sent Events for server-to-client notifications.
MCP also supports optional subscriptions to resource changes. A WebSocket
would make sense later for a separate GUI telemetry need if throttled
updates prove insufficient. [MCP transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) ·
[MCP resources and subscriptions](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)

## Capabilities

| Interface | What the agent can do |
| --- | --- |
| Project and selection | Read the active project ID and revision, selected range or objects, timeline, instruments, mixer routes, and the commands available on each target. Resolve musical positions in bars, beats and ticks. |
| Edit and undo | Edit notes, patterns, clips, fades, stretch and automation. Add instruments and effects, change parameters and presets, route numbered FX strips and sends, and manage sections. Submit one musical edit as one validated command batch with an expected revision. Return affected objects and the resulting revision. |
| Transport and monitoring | Play, stop, seek, loop, solo and mute through the same native host operations used by the GUI. Expose selection, project changes and transport state as summaries. Return meter or spectrum snapshots on demand. |
| Media and results | Import project assets, render a short audition, collect the project, reopen it, and export through the normal project services. Return media references and measured render results so the agent can verify its work. Add recording, external plug-in controls, stems, MIDI and other capabilities as their host implementation lands. |

Discover actions from the shared command registry. Expose concrete schemas and
stable target IDs, including parameter IDs and mixer channel identity. Surface
explicit availability and errors for features that have yet to land. Return
stale-revision errors with current context so the agent can refresh before
retrying. Group multi-step musical edits into one undo where the application
already supports it. Keep context observation, audio processing and persistent
project edits in their existing roles.

Ordinary project edits run through the existing application permission and
history. Let the user detach the agent or stop transport from the GUI. Access
to external file locations, destructive replacement, and actions that spend
money or send media to another service follow the corresponding user
authorization.

## First end-to-end test

Start with the 32-bar Linux project and select the Break in the GUI. Ask:

> Extend the break by four bars, bring in the FM pad over the final two,
> put it on FX 12, automate its filter, and export the break for listening.

Verify that the connected MCP client can discover the active
selection, resolve musical targets, apply and Undo the edit in the GUI, and
produce a native range WAV. Then change a note by hand and have the agent
inspect the updated project. Include stale revision rejection, two clients
editing the same project, reconnect, and GUI undo of an agent command.

Track each Composer action in a coverage list with its tool, resource or
explicit gap. Expand the verified list until the agent can perform every
operation the DAW exposes.
