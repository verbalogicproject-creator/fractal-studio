import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store, describe, controls, xyBinding } from '../src/model.ts';
const control = () => describe('test.edit', 'Edit test', 'clip-4', 'document.edit');
test('unique pattern isolates notes while keeping the source and mixer assignment shared', () => {
  const s = new Store(), ctl = control(); s.command(ctl, { type: 'pattern.unique', clip: 'clip-4' });
  const variant = s.document.clips.find(x => x.id === 'clip-4')!.pattern;
  s.command(ctl, { type: 'step.toggle', pattern: variant, source: 'bass', step: 0 });
  assert.equal(s.document.patterns.find(x => x.id === 'bass')!.parts.bass.includes(0), false);
  assert.equal(s.document.patterns.find(x => x.id === variant)!.parts.bass.includes(0), true);
  assert.equal(s.document.sources.length, 4); assert.equal(s.document.sources.find(x => x.id === 'bass')!.route, '4');
  s.undo(ctl); s.undo(ctl); assert.equal(s.document.clips.find(x => x.id === 'clip-4')!.pattern, 'bass');
});
test('linked repetitions reflect pattern edits; sound duplication is explicit and clones processing independently', () => {
  const s = new Store(), ctl = control(); s.command(ctl, { type: 'clip.repeat', clip: 'clip-4' });
  assert.equal(s.document.clips.at(-1)!.pattern, 'bass');
  s.command(ctl, { type: 'source.duplicate', source: 'bass' });
  const copy = s.document.sources.at(-1)!; assert.notEqual(copy.route, '4');
  s.command(ctl, { type: 'fx.move', route: copy.route, index: 1, delta: -1 });
  assert.deepEqual(s.document.fx['4'].map(fx => fx.name), ['EQ', 'Flanger', 'Compressor']); assert.equal(s.document.fx[copy.route][0].name, 'Flanger');
  assert.notEqual(s.document.fx[copy.route][0].id, s.document.fx['4'][1].id);
});
test('paired XY takes preserve timing, reject invalid data and are one undoable edit', () => {
  const s = new Store(), ctl = control(), points = [{ beat: 0, x: .1, y: .9 }, { beat: 1, x: .8, y: .2 }];
  assert.equal(s.command(ctl, { type: 'automation.take', source: 'bass', effect: '4-fx-2', start: 4, points }), true);
  assert.deepEqual(s.document.takes[0].points, points); s.undo(ctl); assert.equal(s.document.takes.length, 0);
  assert.equal(s.command(ctl, { type: 'automation.take', source: 'bass', effect: '4-fx-2', start: 4, points: [{ beat: 0, x: NaN, y: 0 }] }), false);
  assert.equal(s.document.takes.length, 0);
});
test('history counts gestures/clicks, wraps to eight, preserves transaction identity and monotonic revisions', () => {
  const s = new Store(), ctl = control();
  s.command(ctl, { type: 'param.set', source: 'bass', value: 1200 }, 900, 1200);
  assert.equal(s.history[0].transaction, 'edit-1');
  for (let i = 0; i < 9; i++) s.observe(ctl, i, i);
  assert.equal(s.history.length, 8); assert.equal(s.context().droppedThrough, 2);
  assert.equal(s.context(8).interactions.length, 2);
  const rev = s.document.revision; s.undo(ctl); assert.equal(s.document.revision, rev + 1);
  assert.equal(s.document.sources.find(x => x.id === 'bass')!.cutoff, 900);
});
test('stale targets fail atomically and semantic IDs cannot silently bind a different target', () => {
  const s = new Store(), ctl = control(), before = structuredClone(s.document);
  assert.equal(s.command(ctl, { type: 'param.set', source: 'deleted', value: 1000 }), false);
  assert.deepEqual(s.document, before); assert.equal(s.history.at(-1)!.status, 'failed');
  assert.throws(() => describe(ctl.id, 'Other', 'other-target', ctl.capability), /Conflicting/);
  assert.ok(controls.get(ctl.id)!.references.every(x => !x.path.startsWith('/')));
});

test('control metadata only references admitted capabilities; URLs cannot become executable bindings', () => {
  assert.throws(() => describe('evil', 'Untrusted endpoint', 'bass', 'https://example.invalid/edit'), /Unregistered capability/);
  const ctl = describe('cutoff.test', 'Cutoff', 'bass', 'document.param.set', 'slider');
  assert.equal(ctl.references[0].symbol, 'ParameterSlider');
  assert.equal(Object.hasOwn(ctl, 'endpoint'), false);
});

test('automation clips bind exact FX instances; independent edits/placement never change notes or the original take', () => {
  const s = new Store(), ctl = control(), notes = structuredClone(s.document.patterns);
  assert.deepEqual(xyBinding(s.document, 'bass')?.parameters, ['x', 'y']);
  assert.equal(xyBinding(s.document, 'kick'), undefined);
  s.command(ctl, { type: 'automation.take', source: 'bass', effect: '4-fx-2', start: 4, points: [{ beat: 0, x: .1, y: .9 }, { beat: 1, x: .8, y: .2 }] });
  assert.equal(s.document.takes[0].target, '4-fx-2');
  s.command(ctl, { type: 'automation.duplicate', take: 'take-1' });
  s.command(ctl, { type: 'automation.point', take: 'take-2', index: 0, axis: 'x', value: .6 });
  s.command(ctl, { type: 'automation.move', take: 'take-2', start: 8 });
  assert.equal(s.document.takes[0].points[0].x, .1); assert.equal(s.document.takes[1].points[0].x, .6);
  assert.equal(s.document.takes[1].start, 8); assert.deepEqual(s.document.patterns, notes);
  assert.equal(s.command(ctl, { type: 'automation.take', source: 'kick', effect: '4-fx-2', start: 0, points: [{ beat: 0, x: .5, y: .5 }] }), false);
  s.command(ctl, { type: 'fx.move', route: '4', index: 1, delta: -1 });
  assert.equal(xyBinding(s.document, 'bass')?.effect, '4-fx-2');
});

test('mixer faders edit only their channel, undo, clone independently and reject invalid values', () => {
  const s = new Store(), ctl = describe('mix.test', 'Channel gain', '4', 'document.mixer.gain', 'slider');
  s.command(ctl, { type: 'mixer.gain', route: '4', value: -9 });
  assert.equal(s.document.gains['4'], -9); assert.equal(s.document.gains.master, 0);
  s.command(ctl, { type: 'source.duplicate', source: 'bass' });
  const copy = s.document.sources.at(-1)!; assert.equal(s.document.gains[copy.route], -9);
  s.command(ctl, { type: 'mixer.gain', route: copy.route, value: -3 });
  assert.equal(s.document.gains['4'], -9); s.undo(ctl); assert.equal(s.document.gains[copy.route], -9);
  assert.equal(s.command(ctl, { type: 'mixer.gain', route: '4', value: NaN }), false);
});
