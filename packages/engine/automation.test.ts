import assert from "node:assert/strict";
import test from "node:test";
import { automationPointSchema } from "../project/src/model.ts";
import { curveValue, replaceTouch, splitAutomationPoint } from "./automation.ts";
import { barAt, gridMarks, snapTick } from "./musical-grid.ts";

test("curve points preserve old linear data and play outgoing tension on both axes", () => {
  const linear = [{ tick: 0, values: [0, 1] }, { tick: 100, values: [1, 0] }];
  assert.deepEqual(automationPointSchema.parse(linear[0]), linear[0]);
  assert.deepEqual(curveValue(linear, 50, []), [.5, .5]);
  const eased = [{ ...linear[0], tension: .75 }, linear[1]];
  const values = curveValue(eased, 50, []);
  assert(values[0] < .5 && values[1] > .5);
  assert.deepEqual(curveValue(eased, 100, []), [1, 0]);
  assert.throws(() => automationPointSchema.parse({ ...linear[0], tension: 2 }), /shape/);
});

test("Touch preserves the curve on either side of its handoff guards", () => {
  const existing = [{ tick: 0, values: [0], tension: .9 }, { tick: 120, values: [1] }];
  const recorded = [{ tick: 40, values: [.75] }, { tick: 70, values: [.45] }];
  const combined = replaceTouch(existing, recorded, 0, 120, [0]);
  assert.equal(curveValue(combined, 40, [0])[0], .75);
  assert.equal(curveValue(combined, 70, [0])[0], .45);
  for (const tick of [12, 30, 36, 74, 78, 102, 120]) {
    assert(Math.abs(curveValue(combined, tick, [0])[0] - curveValue(existing, tick, [0])[0]) < 1e-12);
  }
});

test("the time ruler and snapping follow the project meter at a clip offset", () => {
  const meter = [{ tick: 0, numerator: 4, denominator: 4 }, { tick: 7680, numerator: 3, denominator: 4 }];
  assert.deepEqual(barAt(meter, 7680), { number: 3, start: 7680, end: 10560 });
  assert.deepEqual(gridMarks(meter, 7900, 12000, "bar").map(m => [m.tick, m.bar]), [[10560, 4]]);
  assert.equal(snapTick(meter, 8550, 4), 8640);
});

test("holding then splitting a segment preserves the value and exact jump on both axes", () => {
  const held = [{ tick: 0, values: [.2, .3], interpolation: "hold" as const }, { tick: 95, values: [.8, .9] }];
  assert.deepEqual(automationPointSchema.parse(held[0]), held[0]);
  assert.deepEqual(curveValue(held, 94, []), [.2, .3]);
  assert.deepEqual(curveValue(held, 95, []), [.8, .9]);
  const split = splitAutomationPoint(held, 32, []);
  assert.equal(split[1].interpolation, "hold");
  for (const tick of [0, 31, 32, 60, 94, 95]) assert.deepEqual(curveValue(split, tick, []), curveValue(held, tick, []));
});
