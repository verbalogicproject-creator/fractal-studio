import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WINDOW_IDS, createLayout, fitLayout, fitRect, focusWindow,
  restoreLayout, setWindowOpen, setWindowRect, toggleMaximize,
  type Layout, type Rect, type Room,
} from '../src/desktop.ts';

function assertInRoom(rect: Rect, room: Room): void {
  const m = room.width >= 32 && room.height >= 32 ? 8 : 0;
  assert.ok(rect.x >= m && rect.y >= m && rect.width > 0 && rect.height > 0);
  assert.ok(rect.x + rect.width <= room.width - m && rect.y + rect.height <= room.height - m);
}

function assertBoundedZ(layout: Layout): void {
  assert.deepEqual(WINDOW_IDS.map((id) => layout.windows[id].z).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
}

test('fitRect handles large, narrow, tiny, and non-finite rooms and rects', () => {
  const large: Room = { width: 1600, height: 1000 };
  assert.deepEqual(fitRect({ x: 1500, y: -40, width: 100, height: 50 }, large), { x: 1292, y: 8, width: 300, height: 160 });
  assert.deepEqual(fitRect({ x: 50, y: 50, width: 400, height: 300 }, { width: 240, height: 120 }), { x: 8, y: 8, width: 224, height: 104 });
  assert.deepEqual(fitRect({ x: -10, y: 99, width: 300, height: 160 }, { width: 24, height: 20 }), { x: 0, y: 0, width: 24, height: 20 });
  assertInRoom(fitRect({ x: 2000, y: 2000, width: 400, height: 300 }, { width: Number.NaN, height: -5 }), { width: 1200, height: 800 });
  assert.deepEqual(fitRect({ x: Number.NaN, y: Infinity, width: 0, height: -10 }, large), { x: 8, y: 8, width: 300, height: 160 });
});

test('createLayout presets select expected windows and stay within room bounds', () => {
  const room: Room = { width: 1280, height: 800 };
  const [arrange, compose, mix] = [createLayout(room), createLayout(room, 'compose'), createLayout(room, 'mix')];
  for (const layout of [arrange, compose, mix]) {
    assert.equal(layout.version, 1);
    assertBoundedZ(layout);
    for (const id of WINDOW_IDS) assertInRoom(layout.windows[id].rect, room);
  }
  assert.deepEqual(WINDOW_IDS.filter((id) => arrange.windows[id].open), ['playlist', 'rack', 'piano', 'mixer']);
  assert.deepEqual(WINDOW_IDS.filter((id) => compose.windows[id].open), ['playlist', 'rack', 'piano', 'mixer']);
  assert.deepEqual(WINDOW_IDS.filter((id) => mix.windows[id].open), ['playlist', 'mixer']);
  const area = (r: Rect): number => r.width * r.height;
  assert.ok(area(compose.windows.piano.rect) > area(compose.windows.rack.rect));
  assert.ok(area(mix.windows.mixer.rect) > area(mix.windows.playlist.rect));
  assert.ok(mix.windows.mixer.rect.y < mix.windows.playlist.rect.y);

  const tight: Room = { width: 280, height: 150 };
  const tightLayout = createLayout(tight, 'arrange');
  for (const id of WINDOW_IDS) assertInRoom(tightLayout.windows[id].rect, tight);
});

test('restoreLayout rejects malformed inputs and normalizes valid saved data', () => {
  const room: Room = { width: 1000, height: 700 };
  const fallback = createLayout(room, 'arrange');
  const valid = createLayout({ width: 1800, height: 1100 }, 'mix');
  const missingWin = { ...valid.windows } as Record<string, unknown>;
  delete missingWin.context;

  for (const bad of [
    null, 'nope',
    { version: 1, windows: { ...valid.windows, rack: { ...valid.windows.rack, mode: 'maximized', restoreRect: null } } }, { version: 2, windows: valid.windows }, { version: 1, windows: missingWin },
    { version: 1, windows: { ...valid.windows, rogue: valid.windows.mixer } },
    { version: 1, windows: { ...valid.windows, rack: { ...valid.windows.rack, rect: { x: 0, y: 0, width: 0, height: 200 } } } },
    { version: 1, windows: { ...valid.windows, rack: { ...valid.windows.rack, mode: 'minimized' } } },
    { version: 1, windows: { ...valid.windows, rack: { ...valid.windows.rack, z: Number.NaN } } },
    { version: 1, windows: { ...valid.windows, rack: { ...valid.windows.rack, open: 'yes' } } },
  ]) {
    assert.deepEqual(restoreLayout(bad, room), fallback);
  }

  const saved = {
    version: 1,
    extraRoot: 'ignored',
    windows: {
      ...valid.windows,
      playlist: { ...valid.windows.playlist, rect: { x: 3000, y: -900, width: 500, height: 300 }, z: 500 },
      mixer: { ...valid.windows.mixer, z: -20 },
    },
  };
  const restored = restoreLayout(saved, room);
  assert.equal('extraRoot' in restored, false);
  assertBoundedZ(restored);
  assert.equal(restored.windows.playlist.z, 6);
  assert.equal(restored.windows.mixer.z, 1);
  for (const id of WINDOW_IDS) assertInRoom(restored.windows[id].rect, room);
});

test('immutable updates, bounded focus z, open/close preservation, and maximize/resize lifecycle', () => {
  const room: Room = { width: 1200, height: 800 };
  const initial = createLayout(room, 'arrange');
  const snapshot = structuredClone(initial);

  const moved = setWindowRect(initial, 'rack', { x: 600, y: 400, width: 420, height: 240 }, room);
  assert.deepEqual(initial, snapshot);
  assert.deepEqual(moved.windows.rack.rect, { x: 600, y: 400, width: 420, height: 240 });

  let focused = moved;
  for (let i = 0; i < 20; i += 1) focused = focusWindow(focused, WINDOW_IDS[i % WINDOW_IDS.length]);
  assertBoundedZ(focused);
  assert.equal(focused.windows[WINDOW_IDS[19 % WINDOW_IDS.length]].z, 6);

  const closed = setWindowOpen(focused, 'rack', false);
  assert.equal(closed.windows.rack.open, false);
  assert.deepEqual(closed.windows.rack.rect, moved.windows.rack.rect);
  const reopened = setWindowOpen(closed, 'rack', true);
  assert.equal(reopened.windows.rack.open, true);
  assert.equal(reopened.windows.rack.z, 6);
  assert.deepEqual(reopened.windows.rack.rect, moved.windows.rack.rect);

  const maxed = toggleMaximize(reopened, 'rack', room);
  assert.equal(maxed.windows.rack.mode, 'maximized');
  assert.deepEqual(maxed.windows.rack.rect, { x: 8, y: 8, width: 1184, height: 784 });
  assert.deepEqual(maxed.windows.rack.restoreRect, moved.windows.rack.rect);
  assert.deepEqual(setWindowRect(maxed, 'rack', { x: 100, y: 100, width: 320, height: 200 }, room), maxed);

  const closedMaxed = setWindowOpen(maxed, 'rack', false);
  const smallRoom: Room = { width: 500, height: 320 };
  const resized = fitLayout(closedMaxed, smallRoom);
  assert.equal(resized.windows.rack.open, false);
  assert.equal(resized.windows.rack.mode, 'maximized');
  assert.deepEqual(resized.windows.rack.rect, { x: 8, y: 8, width: 484, height: 304 });
  const rr = resized.windows.rack.restoreRect;
  assert.ok(rr !== null && rr.x < 600 && rr.y < 400);
  assertInRoom(rr, smallRoom);

  const restored = toggleMaximize(resized, 'rack', smallRoom);
  assert.equal(restored.windows.rack.mode, 'normal');
  assert.equal(restored.windows.rack.restoreRect, null);
  assert.deepEqual(restored.windows.rack.rect, rr);
  assert.deepEqual(initial, snapshot);
});
