// The synchronous worklet adapter is reused from Creation Studio's
// packages/synth/src/engine/stretch.ts under LicenseRef-Creation-Studio-Original.
// Signalsmith Stretch 1.3.2 by Geraint Luff is MIT-licensed. This runs during
// control-plane preparation. See docs/a19-playlist-stretch.md.
import { createHash } from "node:crypto";
import type { ResidentSample } from "./resident-wav.ts";

export const STRETCH_BLOCK = 128;

type Port = { postMessage(m: unknown): void; onmessage: ((e: { data: unknown[] }) => void) | null };
type Processor = {
  port: Port;
  bufferLength: number;
  inputLatencySeconds: number;
  outputLatencySeconds: number;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
  configure(): void;
  timeMap: unknown[];
  audioBuffers: unknown[];
  audioBuffersStart: number;
  audioBuffersEnd: number;
};
type ProcessorClass = new (options: unknown) => Processor;

let processorClass: ((ctx: { sampleRate: number; currentTime: number }) => ProcessorClass) | undefined;


const SYNC_WASM_FROM = "instantiateAsync(wasmBinary,wasmBinaryFile,info,receiveInstantiationResult).catch(readyPromiseReject);return{}}";
const SYNC_WASM_TO = "receiveInstantiationResult({instance:new WebAssembly.Instance(new WebAssembly.Module(getBinarySync(wasmBinaryFile)),info)});return wasmExports}";
const SYNC_MODULE_FROM = "Module().then(wasmModule => {";
const SYNC_MODULE_TO = "({ then: (cb) => { const m = {}; Module(m); cb(m); } }).then(wasmModule => {";

function build(text: string): (ctx: { sampleRate: number; currentTime: number }) => ProcessorClass {
  for (const [from, to] of [[SYNC_WASM_FROM, SYNC_WASM_TO], [SYNC_MODULE_FROM, SYNC_MODULE_TO]] as const) {
    if (!text.includes(from)) throw new Error("The stretch library changed: its synchronous start-up patch no longer applies.");
    text = text.replace(from, () => to);
  }
  // The text is the library's worklet scope. `with` gives each instance its own sampleRate and a clock we move.
  const make = new Function("AudioWorkletProcessor", "registerProcessor", "ctx", `with (ctx) {\n${text}\n}`) as (base: unknown, reg: unknown, ctx: unknown) => void;
  class Base { port: Port = { postMessage() {}, onmessage: null }; constructor(_options?: unknown) {} }
  return (ctx) => {
    let cls: ProcessorClass | undefined;
    make(Base, (_name: string, c: ProcessorClass) => { cls = c; }, ctx);
    if (!cls) throw new Error("The stretch library did not register its processor.");
    return cls;
  };
}

/** One stretcher: the library's processor with its own WASM instance, driven by `clock` (seconds, set before every block). */
class Stretcher {
  readonly ctx: { sampleRate: number; currentTime: number };
  private proc: Processor;
  private bl = new Float32Array(STRETCH_BLOCK);
  private br = new Float32Array(STRETCH_BLOCK);
  private msg = 0;

  private constructor(sampleRate: number) {
    this.ctx = { sampleRate, currentTime: 0 };
    const cls = processorClass!(this.ctx);
    this.proc = new cls({ numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    if (!this.proc.port.onmessage) throw new Error("The stretch processor did not start.");
  }

  static create(sampleRate: number, source: string): Stretcher {
    processorClass ??= build(source);
    return new Stretcher(sampleRate);
  }

  /** Input latency plus output latency, in frames: how far the library's input window leads its output. */
  get latencyFrames(): number { return this.proc.bufferLength; }

  private call(method: string, ...args: unknown[]): void { this.proc.port.onmessage!({ data: [this.msg++, method, ...args] }); }

  /** Forget everything: a pooled stretcher is as good as new. */
  reset(): void {
    this.proc.timeMap = [{ active: false, input: 0, output: 0, rate: 1, semitones: 0, tonalityHz: 8000, formantSemitones: 0, formantCompensation: false, formantBaseHz: 0, loopStart: 0, loopEnd: 0 }];
    this.proc.audioBuffers = [];
    this.proc.audioBuffersStart = this.proc.audioBuffersEnd = 0;
    this.proc.configure();
    this.ctx.currentTime = 0;
  }

  /**
   * Play `[left, right]` (at the stretcher's sample rate) from input second `input`, at `rate` input seconds per output second and `semitones`
   * of pitch shift, the output second `at` being the one that carries `input`. `loop`: the input seconds [start, end) that wrap.
   */
  start(left: Float32Array, right: Float32Array, at: number, input: number, rate: number, semitones: number, loop?: { start: number; end: number }): void {
    this.reset();
    this.call("addBuffers", [left, right]);
    this.call("schedule", { active: true, output: at, input, rate, semitones, loopStart: loop?.start ?? 0, loopEnd: loop?.end ?? 0 });
  }

  /** The next block of output (STRETCH_BLOCK frames) for the clock `seconds`: [left, right], valid until the next call. */
  block(seconds: number): [Float32Array, Float32Array] {
    this.ctx.currentTime = seconds;
    this.proc.process([[]], [[this.bl, this.br]]);
    return [this.bl, this.br];
  }
}

const workletHash = "fe0e23b6bb5dbffb231a91e7dc39f9d2a7d10c7f793fb0237d819ca748f7f778";

export function prepareStretch(worklet: string) {
  if (createHash("sha256").update(worklet).digest("hex") !== workletHash) {
    throw new Error("The Playlist requires the pinned Signalsmith Stretch 1.3.2 worklet");
  }
  return (input: ResidentSample, stretch: number | { frames: number; speed: number }, budget: number): ResidentSample => {
    if (typeof stretch === "number" && !Number.isInteger(stretch)) throw new Error("Invalid Playlist stretch");
    const frames = typeof stretch === "number" ? Math.max(2, Math.round(input.frames * stretch / 100)) : stretch.frames;
    const speed = typeof stretch === "number" ? 100 / stretch : stretch.speed;
    if (!Number.isSafeInteger(frames) || frames < 2 || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
      throw new Error("Invalid stretch rate or frame count");
    }
    const { rate, sha256 } = input;
    if (frames > rate * 30 || frames * input.channels.length > Math.min(3 * 1024 * 1024, budget)) {
      throw new Error("Stretched WAV exceeds the resident graph bounds");
    }
    const processor = Stretcher.create(rate, worklet);
    const [left, right = left] = input.channels;
    const warmup = Math.ceil(processor.latencyFrames / STRETCH_BLOCK) * STRETCH_BLOCK;
    processor.start(left, right, -warmup / rate, -warmup / rate * speed, speed, 0);
    for (let frame = -warmup; frame < 0; frame += STRETCH_BLOCK) processor.block(frame / rate);
    const channels = input.channels.map(() => new Float32Array(frames));
    for (let frame = 0; frame < frames; frame += STRETCH_BLOCK) {
      const block = processor.block(frame / rate);
      for (const [channel, dest] of channels.entries()) for (let index = 0; index < Math.min(STRETCH_BLOCK, frames - frame); index++) {
        const value = block[channel][index];
        if (!Number.isFinite(value)) throw new Error("Nonfinite Playlist stretch output");
        dest[frame + index] = value;
      }
    }
    return { rate, frames, sha256, channels };
  };
}
