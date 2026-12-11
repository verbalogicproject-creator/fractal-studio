// Private reference probe. Uses pinned committed Faust WASM, not the browser host.
import fs from "node:fs";
import path from "node:path";

const [inputs, eventFile, output, rateText] = process.argv.slice(2);
const rate = Number(rateText);
if (process.argv.length !== 6 || ![44100, 48000].includes(rate)) throw new Error("Usage: node render-wasm.mjs INPUTS EVENTS_JSON NEW_OUTPUT_DIR 48000|44100");
const events = JSON.parse(fs.readFileSync(eventFile, "utf8"));
const total = rate * 4, quantum = 16;
const math = {};
for (const name of ["abs", "acos", "asin", "atan", "atan2", "ceil", "cos", "exp", "floor", "log", "log10", "max", "min", "pow", "round", "sin", "sqrt", "tan", "acosh", "asinh", "atanh", "cosh", "sinh", "tanh"]) math[`_${name}${["abs"].includes(name) ? "" : "f"}`] = Math[name];
math._max_f = Math.max; math._min_f = Math.min; math._fmodf = (x, y) => x % y;
math._remainderf = (x, y) => x - Math.round(x / y) * y;
math._isnanf = Number.isNaN; math._isinff = (x) => !Number.isFinite(x);
math._copysignf = (x, y) => Math.sign(x) === Math.sign(y) ? x : -x;
const modules = ["kick", "psybass", "proeq"].map((name) => {
  const dir = path.join(inputs, "wasm", name), meta = JSON.parse(fs.readFileSync(path.join(dir, "dsp-meta.json")));
  const module = new WebAssembly.Module(fs.readFileSync(path.join(dir, "dsp-module.wasm")));
  const align = (n) => Math.ceil(n / 16) * 16;
  const dsp = 16, ptrs = align(dsp + meta.size), buffers = ptrs + 64;
  const memory = new WebAssembly.Memory({ initial: Math.ceil((buffers + 4 * quantum * 4) / 65536) + 1 });
  const x = new WebAssembly.Instance(module, { env: { memory, memoryBase: 0, tableBase: 0, ...math } }).exports;
  const f32 = new Float32Array(memory.buffer), i32 = new Int32Array(memory.buffer);
  for (let c = 0; c < 2; c++) { i32[(ptrs >> 2) + c] = buffers + c * quantum * 4; i32[(ptrs >> 2) + 8 + c] = buffers + (2 + c) * quantum * 4; }
  const params = new Map();
  const walk = (items) => items.forEach((item) => item.items ? walk(item.items) : item.address && params.set(item.address.replace(/^\/[^/]+\//, ""), item.index));
  walk(meta.ui); x.init(dsp, rate);
  return { meta, set(key, value) { if (!params.has(key)) throw new Error(`Unknown parameter ${key}`); x.setParamValue(dsp, params.get(key), value); },
    compute(n) { x.compute(dsp, n, ptrs, ptrs + 32); },
    input(c) { return f32.subarray((buffers >> 2) + c * quantum, (buffers >> 2) + (c + 1) * quantum); },
    output(c) { return f32.subarray((buffers >> 2) + (2 + c) * quantum, (buffers >> 2) + (3 + c) * quantum); } };
});
events.sort((a, b) => a.frame - b.frame);
let next = 0;
const out = Buffer.alloc(total * 2 * 4), start = performance.now();
for (let f = 0; f < total;) {
  while (next < events.length && events[next].frame === f) { const e = events[next++]; modules[e.module].set(e.parameter, e.value); }
  const n = Math.min(quantum - f % quantum, next < events.length ? events[next].frame - f : quantum, total - f);
  if (n <= 0) throw new Error("Invalid event timeline");
  modules[0].compute(n); modules[1].compute(n);
  for (let c = 0; c < 2; c++) for (let k = 0; k < n; k++) modules[2].input(c)[k] = modules[0].output(c)[k] + modules[1].output(c)[k];
  modules[2].compute(n);
  for (let c = 0; c < 2; c++) for (let k = 0; k < n; k++) { const v = modules[2].output(c)[k]; if (!Number.isFinite(v)) throw new Error("Nonfinite audio"); out.writeFloatLE(v, ((f + k) * 2 + c) * 4); }
  f += n;
}
fs.mkdirSync(output); fs.writeFileSync(path.join(output, "audio.f32"), out);
fs.writeFileSync(path.join(output, "render.json"), JSON.stringify({ format: "f32le", sampleRate: rate, channels: 2, frames: total, data: "audio.f32" }) + "\n");
console.log(JSON.stringify({ sampleRate: rate, frames: total, renderSeconds: (performance.now() - start) / 1000, reference: "Committed Faust WASM single instances; not browser voice allocator or full-song engine parity" }));
