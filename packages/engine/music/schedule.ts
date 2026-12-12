// SPDX-License-Identifier: Apache-2.0
// Ported from SAG-synth src/core/schedule.ts (Copyright 2026 Eyal Nof, Apache-2.0).
// Changes: a structural Timeline type instead of SAG's Song; MIDI pitch numbers; the
// Tone-specific tick snapping (windowStartBeats) is dropped because our render Workers
// window by whole frames, which tile exactly.
//
// Which note events fall in a window of the timeline, as a pure function. The render Worker
// asks for the next window every chunk; nothing is pre-baked, so an edit lands on the next
// window with no invalidation step. Positions are playback time (the timeline unrolled
// through its loop), so windows derived from whole frames tile exactly. Loop wrap, swing, mute/solo and the order of
// simultaneous events are decided here, so they are unit tests rather than found by ear.

export interface TimelineNote {
  id: string;
  /** Beats. */
  time: number;
  duration: number;
  pitch: number;
  velocity: number;
  /** The song note's slide flag (glide in from the previous note), carried so nobody has to parse the id for it. */
  slide?: boolean;
  /** The song note's accent mark, carried for the same reason. */
  accent?: boolean;
}

export interface TimelineTrack {
  id: string;
  notes: readonly TimelineNote[];
  muted?: boolean;
  solo?: boolean;
  drum?: boolean;
}

export interface Timeline {
  tracks: readonly TimelineTrack[];
  loop: { enabled: boolean; start: number; end: number };
  /** 0..1 */
  swing: number;
  swingSubdivision: "8n" | "16n";
}

export interface ScheduledEvent {
  /** Beats from the window's start, swing applied. Never negative. */
  offset: number;
  kind: "on" | "off";
  trackId: string;
  noteId: string;
  pitch: number;
  velocity: number;
  drum: boolean;
  /**
   * False for a muted track, or a non-solo track while another is soloed. Still reported,
   * because a duck keyed to a muted kick keeps ducking, like a pre-fader sidechain send.
   */
  audible: boolean;
}

/**
 * How far swing delays a note at `beat`, in beats: a half-sine across each pair of
 * subdivisions, so the downbeat and the pair boundary never move and the off-beat moves most,
 * by amount * pair / 3 at full swing (Tone's Transport formula).
 */
export function swingDelay(beat: number, amount: number, subdivision: "8n" | "16n"): number {
  if (amount <= 0) return 0;
  const pair = subdivision === "8n" ? 1 : 0.5;
  const within = ((beat % pair) + pair) % pair;
  return Math.sin((within / pair) * Math.PI) * amount * (pair / 3);
}

/** Tracks that can be heard: solo wins over everything, mute over the rest. */
export function audibleTrackIds(timeline: Timeline): Set<string> {
  const soloed = timeline.tracks.filter((track) => track.solo);
  const pool = soloed.length > 0 ? soloed : timeline.tracks;
  return new Set(pool.filter((track) => !track.muted).map((track) => track.id));
}

interface Segment {
  /** Timeline beats [from, to), inside the loop once it has wrapped. */
  from: number;
  to: number;
  /** Where `from` sits relative to the window's start. */
  offset: number;
}

/**
 * The window [from, to) of playback time, unrolled into stretches of timeline. Playback time
 * is the timeline unrolled: before loop.end it maps to itself; after that, cycle c covers
 * [loop.end + c·L, loop.end + (c+1)·L) and maps to [loop.start, loop.end). Every boundary is
 * computed from the cycle index alone, so two windows that share an end point agree on it
 * exactly and consecutive windows tile, whatever their size.
 */
function segments(timeline: Timeline, from: number, to: number): Segment[] {
  const { loop } = timeline;
  if (!loop.enabled || !(loop.end > loop.start)) return [{ from, to, offset: 0 }];
  const out: Segment[] = [];
  if (from < loop.end) out.push({ from, to: Math.min(to, loop.end), offset: 0 });
  const span = loop.end - loop.start;
  for (let c = Math.max(0, Math.floor((from - loop.end) / span)); loop.end + c * span < to; c++) {
    const cycleStart = loop.end + c * span, cycleEnd = loop.end + (c + 1) * span;
    const a = Math.max(from, cycleStart), b = Math.min(to, cycleEnd);
    if (!(b > a)) continue;
    out.push({ from: loop.start + (a - cycleStart), to: b === cycleEnd ? loop.end : loop.start + (b - cycleStart), offset: a - from });
  }
  return out;
}

/** A note's off beat, clipped to the loop end when looping, or the wrap would leave it stuck. */
function offBeat(timeline: Timeline, time: number, duration: number): number {
  const end = time + duration;
  const { loop } = timeline;
  if (loop.enabled && time < loop.end) return Math.min(end, loop.end);
  return end;
}

/**
 * Every note-on and note-off in playback time [from, from + length), offsets relative to
 * `from`, in the order they must be applied:
 * by offset; at equal offsets off before on (a note ending where the next starts frees its
 * voice first: the psytrance case, where the same note retriggers every 16th); then by
 * trackId and noteId, so the result depends on the data, not on array order.
 * Membership uses the unswung beat; swing only delays.
 */
export function eventsInWindow(timeline: Timeline, from: number, length: number): ScheduledEvent[] {
  if (!(length > 0)) return [];
  const audible = audibleTrackIds(timeline);
  const events: ScheduledEvent[] = [];
  for (const segment of segments(timeline, from, from + length)) {
    for (const track of timeline.tracks) collect(timeline, track, segment, audible.has(track.id), events);
  }
  return events.sort(
    (a, b) =>
      a.offset - b.offset ||
      (a.kind === b.kind ? 0 : a.kind === "off" ? -1 : 1) ||
      a.trackId.localeCompare(b.trackId) ||
      a.noteId.localeCompare(b.noteId),
  );
}

function collect(timeline: Timeline, track: TimelineTrack, segment: Segment, audible: boolean, out: ScheduledEvent[]): void {
  const { swing, swingSubdivision, loop } = timeline;
  for (const note of track.notes) {
    const base = { trackId: track.id, noteId: note.id, pitch: note.pitch, velocity: note.velocity, drum: track.drum === true, audible };
    const delay = swingDelay(note.time, swing, swingSubdivision);
    if (note.time >= segment.from && note.time < segment.to) {
      out.push({ ...base, kind: "on", offset: segment.offset + (note.time - segment.from) + delay });
    }
    // The off is swung by the on's delay, so swing moves a note rather than stretching it.
    const off = offBeat(timeline, note.time, note.duration);
    if (off >= segment.from && off < segment.to) {
      out.push({ ...base, kind: "off", offset: segment.offset + (off - segment.from) + delay });
    }
    // An off clipped to loop.end falls outside the half-open segment: emit it at the segment end.
    if (off === segment.to && loop.enabled && off === loop.end && note.time < off) {
      out.push({ ...base, kind: "off", offset: segment.offset + (off - segment.from) + delay });
    }
  }
}
