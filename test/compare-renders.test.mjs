import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { RenderComparisonInputError, compareRenders } from "../tools/compare-renders.mjs";

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "compare-renders.mjs");
const tempDirs = [];

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fractal-compare-renders-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function encodeF32Le(samples) {
  const buf = Buffer.alloc(samples.length * 4);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i < samples.length; i += 1) view.setFloat32(i * 4, samples[i], true);
  return buf;
}

function writeFixture(dir, name, samples, opts = {}) {
  const { writePayload = true, rawBuffer, ...overrides } = opts;
  const data = overrides.data ?? `${name}.f32`;
  const channels = overrides.channels ?? 2;
  const frames = overrides.frames ?? samples.length / channels;
  if (writePayload) {
    const payloadPath = path.resolve(dir, data);
    fs.mkdirSync(path.dirname(payloadPath), { recursive: true });
    fs.writeFileSync(payloadPath, rawBuffer ?? encodeF32Le(samples));
  }
  const manifest = { format: "f32le", sampleRate: 48000, channels, frames, data, ...overrides };
  const manifestPath = path.join(dir, `${name}.json`);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
  return manifestPath;
}

function assertBadInput(fn, code) {
  assert.throws(fn, (err) => err instanceof RenderComparisonInputError && err.code === code);
}

function runCliSubprocess(args) {
  const proc = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8" });
  assert.equal(proc.error, undefined);
  assert.equal(proc.signal, null);
  assert.equal(proc.stderr, "");
  return { status: proc.status, json: JSON.parse(proc.stdout) };
}

describe("compareRenders: arithmetic and streaming", () => {
  it("computes exact metrics and enforces inclusive pass/fail thresholds", () => {
    const dir = createTempDir();
    // left=[0.5,-0.5,0.5,-0.5] (peak 0.5, rms 0.5), right=[0.75,-0.5,0.5,-0.5] (peak 0.75)
    // err=[0.25,0,0,0] -> maxAbsoluteError=0.25, rmsError=sqrt(0.0625/4)=0.125
    const left = writeFixture(dir, "left", [0.5, -0.5, 0.5, -0.5]);
    const right = writeFixture(dir, "right", [0.75, -0.5, 0.5, -0.5]);

    const exactPass = compareRenders(left, right, { maxAbsoluteError: 0.25, rmsError: 0.125 });
    assert.equal(exactPass.passed, true);
    assert.equal(exactPass.status, "pass");
    assert.deepEqual(exactPass.metrics, {
      sampleCount: 4, maxAbsoluteError: 0.25, rmsError: 0.125, referenceRms: 0.5, leftPeak: 0.5, rightPeak: 0.75,
    });

    const failMax = compareRenders(left, right, { maxAbsoluteError: 0.25 - 1e-7, rmsError: 0.125 });
    assert.equal(failMax.passed, false);
    assert.equal(failMax.checks.maxAbsoluteError.passed, false);
    assert.equal(failMax.checks.rmsError.passed, true);

    const failRms = compareRenders(left, right, { maxAbsoluteError: 0.25, rmsError: 0.125 - 1e-7 });
    assert.equal(failRms.passed, false);
    assert.equal(failRms.checks.maxAbsoluteError.passed, true);
    assert.equal(failRms.checks.rmsError.passed, false);
  });

  it("passes zero-tolerance identity and performs no gain matching or offset correction", () => {
    const dir = createTempDir();
    const base = [0.0, 0.5, -0.25, 0.25];
    const left = writeFixture(dir, "left", base, { channels: 1, frames: 4 });
    const same = writeFixture(dir, "same", base, { channels: 1, frames: 4 });
    const scaled = writeFixture(dir, "scaled", base.map((x) => x * 2), { channels: 1, frames: 4 });
    const shifted = writeFixture(dir, "shifted", [0.5, -0.25, 0.25, 0.0], { channels: 1, frames: 4 });

    assert.equal(compareRenders(left, same, { maxAbsoluteError: 0, rmsError: 0 }).passed, true);
    assert.equal(compareRenders(left, scaled, { maxAbsoluteError: 0.01, rmsError: 0.01 }).metrics.maxAbsoluteError, 0.5);
    assert.equal(compareRenders(left, shifted, { maxAbsoluteError: 0.01, rmsError: 0.01 }).metrics.maxAbsoluteError, 0.75);
  });

  it("streams multi-chunk renders without spreading large arrays", () => {
    const dir = createTempDir();
    const n = 40000;
    const leftBuf = Buffer.alloc(n * 4);
    const rightBuf = Buffer.alloc(n * 4);
    const lv = new DataView(leftBuf.buffer, leftBuf.byteOffset, leftBuf.byteLength);
    const rv = new DataView(rightBuf.buffer, rightBuf.byteOffset, rightBuf.byteLength);
    for (let i = 0; i < n; i += 1) {
      lv.setFloat32(i * 4, 0.25, true);
      rv.setFloat32(i * 4, i === n - 1 ? 0.75 : 0.25, true);
    }
    const left = writeFixture(dir, "big-l", [], { channels: 1, frames: n, rawBuffer: leftBuf });
    const right = writeFixture(dir, "big-r", [], { channels: 1, frames: n, rawBuffer: rightBuf });
    const res = compareRenders(left, right, { maxAbsoluteError: 0.5, rmsError: 0.0025 });
    assert.equal(res.passed, true);
    assert.deepEqual(res.metrics, {
      sampleCount: n, maxAbsoluteError: 0.5, rmsError: 0.0025, referenceRms: 0.25, leftPeak: 0.25, rightPeak: 0.75,
    });
  });
});

describe("compareRenders: validation and safety", () => {
  it("rejects mismatched rate/channels/frames and truncated/oversized payloads", () => {
    const dir = createTempDir();
    const base = writeFixture(dir, "base", [0.5, -0.5, 0.25, -0.25]);
    const tol = { maxAbsoluteError: 1, rmsError: 1 };
    const diffRate = writeFixture(dir, "rate", [0.5, -0.5, 0.25, -0.25], { sampleRate: 44100 });
    const diffCh = writeFixture(dir, "ch", [0.5, -0.5, 0.25, -0.25], { channels: 1, frames: 4 });
    const diffFr = writeFixture(dir, "fr", [0.5, -0.5], { frames: 1 });
    for (const m of [diffRate, diffCh, diffFr]) assertBadInput(() => compareRenders(base, m, tol), "METADATA_MISMATCH");

    const trunc = writeFixture(dir, "trunc", [], { frames: 2, rawBuffer: encodeF32Le([0.5, -0.5, 0.25]) });
    const over = writeFixture(dir, "over", [], { frames: 2, rawBuffer: encodeF32Le([0.5, -0.5, 0.25, -0.25, 0]) });
    for (const m of [trunc, over]) assertBadInput(() => compareRenders(base, m, tol), "PAYLOAD_SIZE_MISMATCH");
  });

  it("rejects NaN/Infinity samples and invalid or omitted tolerances", () => {
    const dir = createTempDir();
    const clean = writeFixture(dir, "clean", [0.25, -0.25]);
    const nan = writeFixture(dir, "nan", [Number.NaN, -0.25]);
    const inf = writeFixture(dir, "inf", [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
    const huge = { maxAbsoluteError: Number.MAX_VALUE, rmsError: Number.MAX_VALUE };
    assertBadInput(() => compareRenders(nan, clean, huge), "NON_FINITE_SAMPLE");
    assertBadInput(() => compareRenders(clean, nan, huge), "NON_FINITE_SAMPLE");
    assertBadInput(() => compareRenders(clean, inf, huge), "NON_FINITE_SAMPLE");

    const badTols = [
      undefined, {}, { maxAbsoluteError: 0.1 }, { maxAbsoluteError: Number.NaN, rmsError: 0 },
      { maxAbsoluteError: Number.POSITIVE_INFINITY, rmsError: 0 }, { maxAbsoluteError: -1e-6, rmsError: 0 },
      { maxAbsoluteError: "0.1", rmsError: 0 }, { maxAbsoluteError: 0, rmsError: 0, extra: 1 },
    ];
    for (const t of badTols) assertBadInput(() => compareRenders(clean, clean, t), "INVALID_TOLERANCE");
  });

  it("rejects unsafe data paths, symlink escapes when permitted, and malformed manifests", () => {
    const dir = createTempDir();
    const subDir = path.join(dir, "renders");
    fs.mkdirSync(subDir, { recursive: true });
    const outside = path.join(dir, "outside.f32");
    fs.writeFileSync(outside, encodeF32Le([0.5, -0.5]));

    const nestedL = writeFixture(subDir, "ok-l", [0.5, -0.5], { data: "nested/a.f32" });
    const nestedR = writeFixture(subDir, "ok-r", [0.5, -0.5], { data: "./nested/a.f32", writePayload: false });
    assert.equal(compareRenders(nestedL, nestedR, { maxAbsoluteError: 0, rmsError: 0 }).passed, true);

    const unsafe = [outside, "/etc/passwd", "C:\\temp\\a.f32", "../outside.f32", "..\\outside.f32", "nested/../../outside.f32", "."];
    for (let i = 0; i < unsafe.length; i += 1) {
      const m = writeFixture(subDir, `u-${i}`, [0.5, -0.5], { data: unsafe[i], writePayload: false });
      assertBadInput(() => compareRenders(nestedL, m, { maxAbsoluteError: 1, rmsError: 1 }), "UNSAFE_DATA_PATH");
    }

    let symlinkCreated = false;
    try {
      fs.symlinkSync(outside, path.join(subDir, "escape-link.f32"));
      symlinkCreated = true;
    } catch (err) {
      if (!["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(err?.code)) throw err;
    }
    if (symlinkCreated) {
      const sm = writeFixture(subDir, "sym", [0.5, -0.5], { data: "escape-link.f32", writePayload: false });
      assertBadInput(() => compareRenders(nestedL, sm, { maxAbsoluteError: 1, rmsError: 1 }), "UNSAFE_DATA_PATH");
    }

    const badJson = path.join(subDir, "bad.json");
    fs.writeFileSync(badJson, "{bad", "utf8");
    assertBadInput(() => compareRenders(nestedL, badJson, { maxAbsoluteError: 1, rmsError: 1 }), "INVALID_MANIFEST_JSON");

    const malformed = [
      [], { format: "f64le", sampleRate: 48000, channels: 2, frames: 1, data: "nested/a.f32" },
      { format: "f32le", sampleRate: 0, channels: 2, frames: 1, data: "nested/a.f32" },
      { format: "f32le", sampleRate: 48000, channels: 1.5, frames: 1, data: "nested/a.f32" },
      { format: "f32le", sampleRate: 48000, channels: 2, frames: -1, data: "nested/a.f32" },
      { format: "f32le", sampleRate: 48000, channels: 2, frames: 1, data: "nested/a.f32", extra: true },
    ];
    for (let i = 0; i < malformed.length; i += 1) {
      const p = path.join(subDir, `mf-${i}.json`);
      fs.writeFileSync(p, JSON.stringify(malformed[i]), "utf8");
      assertBadInput(() => compareRenders(nestedL, p, { maxAbsoluteError: 1, rmsError: 1 }), "INVALID_MANIFEST");
    }
  });
});

describe("compare-renders CLI: exit codes and JSON stdout", () => {
  it("exits 0 on pass, 1 on valid comparison failure, and 2 on bad CLI/input", () => {
    const dir = createTempDir();
    const left = writeFixture(dir, "left", [0.5, -0.5, 0.5, -0.5]);
    const right = writeFixture(dir, "right", [0.75, -0.5, 0.5, -0.5]);
    const nanRight = writeFixture(dir, "nan", [Number.NaN, -0.5, 0.5, -0.5]);

    const pass = runCliSubprocess([left, right, "--max-absolute-error=0.25", "--rms-error", "0.125"]);
    assert.equal(pass.status, 0);
    assert.equal(pass.json.status, "pass");
    assert.equal(pass.json.metrics.rmsError, 0.125);

    const fail = runCliSubprocess([left, right, "--max-absolute-error", "0.1", "--rms-error", "0.2"]);
    assert.equal(fail.status, 1);
    assert.equal(fail.json.status, "fail");
    assert.equal(fail.json.checks.maxAbsoluteError.passed, false);

    const badArgs = [
      [left, "--max-absolute-error", "0", "--rms-error", "0"],
      [left, right, "--max-absolute-error", "0"],
      [left, right, "--max-absolute-error", "0", "--rms-error", "0", "--unknown"],
      [left, right, "--max-absolute-error", "0", "--max-absolute-error=0", "--rms-error", "0"],
      [left, right, "--max-absolute-error", "NaN", "--rms-error", "0"],
      [left, right, "--max-absolute-error", "-0.1", "--rms-error", "0"],
      [left, nanRight, "--max-absolute-error", "1e30", "--rms-error", "1e30"],
    ];
    for (const args of badArgs) {
      const res = runCliSubprocess(args);
      assert.equal(res.status, 2);
      assert.equal(res.json.status, "error");
      assert.equal(res.json.passed, false);
      assert.equal(typeof res.json.error?.code, "string");
    }
  });
});
