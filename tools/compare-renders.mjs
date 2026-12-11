import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST_KEYS = ["format", "sampleRate", "channels", "frames", "data"];
const TOLERANCE_KEYS = ["maxAbsoluteError", "rmsError"];
const CHUNK_BYTES = 16384 * 4;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const NONNEG_NUM_RE = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export class RenderComparisonInputError extends Error {
  constructor(code, message) { super(message); this.name = "RenderComparisonInputError"; this.code = code; }
}

const badInput = (code, message) => { throw new RenderComparisonInputError(code, message); };
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function assertExactKeys(obj, expected, code, label) {
  const keys = Object.keys(obj);
  if (keys.length !== expected.length || !expected.every((k) => Object.hasOwn(obj, k))) {
    badInput(code, `${label} must have exact fields: ${expected.join(", ")}`);
  }
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel !== "" && rel !== "." && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function validateTolerances(tolerances) {
  if (!isObj(tolerances)) badInput("INVALID_TOLERANCE", "Tolerances object is required");
  assertExactKeys(tolerances, TOLERANCE_KEYS, "INVALID_TOLERANCE", "Tolerances");
  const out = {};
  for (const k of TOLERANCE_KEYS) {
    const v = tolerances[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      badInput("INVALID_TOLERANCE", `Tolerance "${k}" must be a finite nonnegative number`);
    }
    out[k] = v === 0 ? 0 : v;
  }
  return out;
}

function resolveSafeDataPath(manifestPath, dataField, side) {
  if (typeof dataField !== "string" || dataField.length === 0) {
    badInput("INVALID_MANIFEST", `${side} manifest "data" must be a non-empty relative path`);
  }
  const hasRoot = dataField.includes("\0") || path.isAbsolute(dataField) ||
    path.posix.isAbsolute(dataField) || path.win32.isAbsolute(dataField) || /^[a-zA-Z]:/.test(dataField);
  const norm = path.posix.normalize(dataField.replace(/\\/g, "/"));
  const manifestDir = path.dirname(manifestPath);
  const resolved = path.resolve(manifestDir, dataField);
  if (hasRoot || norm === "." || norm === ".." || norm.startsWith("../") || norm.startsWith("/") || !isInsideDir(manifestDir, resolved)) {
    badInput("UNSAFE_DATA_PATH", `${side} manifest "data" must stay within manifest directory`);
  }
  let stat, realDir, realData;
  try {
    stat = fs.statSync(resolved, { bigint: true });
    if (!stat.isFile()) badInput("PAYLOAD_READ_ERROR", `${side} payload is not a regular file`);
    realDir = fs.realpathSync(manifestDir);
    realData = fs.realpathSync(resolved);
  } catch (err) {
    if (err instanceof RenderComparisonInputError) throw err;
    badInput("PAYLOAD_READ_ERROR", `Failed to access ${side} payload: ${err.message}`);
  }
  if (!isInsideDir(realDir, realData)) badInput("UNSAFE_DATA_PATH", `${side} "data" escapes via symlink`);
  return { dataPath: resolved, dataByteSize: stat.size };
}

function loadManifest(manifestPath, side) {
  if (typeof manifestPath !== "string" || manifestPath.trim().length === 0) {
    badInput("INVALID_ARGUMENT", `${side} manifest path must be a non-empty string`);
  }
  const resolvedPath = path.resolve(manifestPath);
  let raw, parsed;
  try {
    if (!fs.statSync(resolvedPath).isFile()) badInput("MANIFEST_READ_ERROR", `${side} manifest is not a file`);
    raw = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    if (err instanceof RenderComparisonInputError) throw err;
    badInput("MANIFEST_READ_ERROR", `Failed to read ${side} manifest: ${err.message}`);
  }
  try { parsed = JSON.parse(raw); } catch (err) {
    badInput("INVALID_MANIFEST_JSON", `${side} manifest is not valid JSON: ${err.message}`);
  }
  if (!isObj(parsed)) badInput("INVALID_MANIFEST", `${side} manifest must be a JSON object`);
  assertExactKeys(parsed, MANIFEST_KEYS, "INVALID_MANIFEST", `${side} manifest`);
  if (parsed.format !== "f32le") badInput("INVALID_MANIFEST", `${side} manifest "format" must be "f32le"`);
  for (const field of ["sampleRate", "channels", "frames"]) {
    if (typeof parsed[field] !== "number" || !Number.isSafeInteger(parsed[field]) || parsed[field] <= 0) {
      badInput("INVALID_MANIFEST", `${side} manifest "${field}" must be a positive safe integer`);
    }
  }
  const samplesBig = BigInt(parsed.frames) * BigInt(parsed.channels);
  const bytesBig = samplesBig * 4n;
  if (samplesBig > MAX_SAFE || bytesBig > MAX_SAFE) badInput("INVALID_MANIFEST", `${side} dimensions overflow`);
  const { dataPath, dataByteSize } = resolveSafeDataPath(resolvedPath, parsed.data, side);
  if (dataByteSize !== bytesBig) {
    badInput("PAYLOAD_SIZE_MISMATCH", `${side} payload size ${dataByteSize} != expected ${bytesBig} bytes`);
  }
  return {
    manifestPath: resolvedPath, dataPath, data: parsed.data, format: parsed.format,
    sampleRate: parsed.sampleRate, channels: parsed.channels, frames: parsed.frames, byteLength: Number(bytesBig),
  };
}

function readExact(fd, buf, count, side) {
  for (let off = 0; off < count; ) {
    const n = fs.readSync(fd, buf, off, count - off, null);
    if (n === 0) badInput("PAYLOAD_SIZE_MISMATCH", `${side} payload ended unexpectedly`);
    off += n;
  }
}

export function compareRenders(leftManifestPath, rightManifestPath, tolerances) {
  const tol = validateTolerances(tolerances);
  const left = loadManifest(leftManifestPath, "left");
  const right = loadManifest(rightManifestPath, "right");
  for (const field of ["sampleRate", "channels", "frames"]) {
    if (left[field] !== right[field]) badInput("METADATA_MISMATCH", `${field} mismatch`);
  }
  const leftBuf = Buffer.allocUnsafe(CHUNK_BYTES), rightBuf = Buffer.allocUnsafe(CHUNK_BYTES), probe = Buffer.allocUnsafe(1);
  let leftFd, rightFd, maxAbsoluteError = 0, sumSqErr = 0, sumSqRef = 0, leftPeak = 0, rightPeak = 0, idx = 0;
  try {
    leftFd = fs.openSync(left.dataPath, "r");
    rightFd = fs.openSync(right.dataPath, "r");
    for (let rem = BigInt(left.byteLength), chunk = BigInt(CHUNK_BYTES); rem > 0n; ) {
      const toRead = Number(rem < chunk ? rem : chunk);
      readExact(leftFd, leftBuf, toRead, "left");
      readExact(rightFd, rightBuf, toRead, "right");
      const lv = new DataView(leftBuf.buffer, leftBuf.byteOffset, toRead);
      const rv = new DataView(rightBuf.buffer, rightBuf.byteOffset, toRead);
      for (let off = 0; off < toRead; off += 4, idx += 1) {
        const ls = lv.getFloat32(off, true), rs = rv.getFloat32(off, true);
        if (!Number.isFinite(ls) || !Number.isFinite(rs)) {
          badInput("NON_FINITE_SAMPLE", `Non-finite sample at index ${idx} (left=${ls}, right=${rs})`);
        }
        const al = Math.abs(ls), ar = Math.abs(rs), ae = Math.abs(ls - rs);
        if (al > leftPeak) leftPeak = al;
        if (ar > rightPeak) rightPeak = ar;
        if (ae > maxAbsoluteError) maxAbsoluteError = ae;
        sumSqErr += ae * ae;
        sumSqRef += ls * ls;
      }
      rem -= BigInt(toRead);
    }
    if (fs.readSync(leftFd, probe, 0, 1, null) !== 0 || fs.readSync(rightFd, probe, 0, 1, null) !== 0) {
      badInput("PAYLOAD_SIZE_MISMATCH", "Payload has unexpected trailing bytes");
    }
  } finally {
    if (leftFd !== undefined) fs.closeSync(leftFd);
    if (rightFd !== undefined) fs.closeSync(rightFd);
  }
  const sampleCount = left.frames * left.channels;
  const rmsError = Math.sqrt(sumSqErr / sampleCount), referenceRms = Math.sqrt(sumSqRef / sampleCount);
  if (![maxAbsoluteError, rmsError, referenceRms, leftPeak, rightPeak].every(Number.isFinite)) {
    badInput("NON_FINITE_METRIC", "Computed metric is not finite");
  }
  const maxOk = maxAbsoluteError <= tol.maxAbsoluteError, rmsOk = rmsError <= tol.rmsError, passed = maxOk && rmsOk;
  return {
    status: passed ? "pass" : "fail", passed, left, right, tolerances: tol,
    metrics: { sampleCount, maxAbsoluteError, rmsError, referenceRms, leftPeak, rightPeak },
    checks: {
      maxAbsoluteError: { actual: maxAbsoluteError, tolerance: tol.maxAbsoluteError, passed: maxOk },
      rmsError: { actual: rmsError, tolerance: tol.rmsError, passed: rmsOk },
    },
  };
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) badInput("INVALID_ARGUMENT", "Arguments must be an array");
  const pos = [], opts = { "--max-absolute-error": undefined, "--rms-error": undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i], eq = tok.indexOf("="), flag = eq === -1 ? tok : tok.slice(0, eq);
    if (Object.hasOwn(opts, flag)) {
      if (opts[flag] !== undefined) badInput("INVALID_ARGUMENT", `Duplicate option: ${flag}`);
      if (eq !== -1) opts[flag] = tok.slice(eq + 1);
      else if (i + 1 < argv.length) opts[flag] = argv[++i];
      else badInput("INVALID_ARGUMENT", `Missing value for ${flag}`);
    } else if (tok.startsWith("-")) badInput("INVALID_ARGUMENT", `Unknown option: ${tok}`);
    else pos.push(tok);
  }
  if (pos.length !== 2) badInput("INVALID_ARGUMENT", `Expected 2 manifest paths, got ${pos.length}`);
  const parseNum = (flag) => {
    const raw = opts[flag];
    if (raw === undefined) badInput("INVALID_TOLERANCE", `Missing ${flag}`);
    const n = NONNEG_NUM_RE.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isFinite(n) || n < 0) badInput("INVALID_TOLERANCE", `Invalid ${flag}: must be finite nonnegative`);
    return n === 0 ? 0 : n;
  };
  return {
    leftManifestPath: pos[0], rightManifestPath: pos[1],
    tolerances: { maxAbsoluteError: parseNum("--max-absolute-error"), rmsError: parseNum("--rms-error") },
  };
}

export function runCli(argv, stdout = process.stdout) {
  try {
    const { leftManifestPath, rightManifestPath, tolerances } = parseCliArgs(argv);
    const result = compareRenders(leftManifestPath, rightManifestPath, tolerances);
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.passed ? 0 : 1;
  } catch (err) {
    const code = err instanceof RenderComparisonInputError ? err.code : "UNEXPECTED_ERROR";
    stdout.write(`${JSON.stringify({ status: "error", passed: false, error: { code, message: String(err?.message ?? err) } }, null, 2)}\n`);
    return 2;
  }
}

if (process.argv[1]) {
  const self = fileURLToPath(import.meta.url), invoked = path.resolve(process.argv[1]);
  let isMain = self === invoked;
  try { isMain = fs.realpathSync(self) === fs.realpathSync(invoked); } catch {}
  if (isMain) process.exitCode = runCli(process.argv.slice(2));
}
