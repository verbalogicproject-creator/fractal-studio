# Phase 1 Render Comparison (`tools/compare-renders.mjs`)

Date: 2026-12-11

`tools/compare-renders.mjs` is a dependency-free Node 22 ES module and CLI that compares two raw float32 audio renders against explicit caller-supplied tolerances, following the Phase 1 render format contract in [`docs/phase1.md`](phase1.md).

## Render Format Contract

Each render is described by a JSON manifest with exact required fields and no unsupported extra fields:

```json
{
  "format": "f32le",
  "sampleRate": 48000,
  "channels": 2,
  "frames": 48000,
  "data": "relative-file.f32"
}
```

Validation rules applied to **both** renders before comparison:

- `format` must be strictly `"f32le"` (little-endian IEEE 754 32-bit float interleaved samples).
- `sampleRate`, `channels`, and `frames` must be positive safe integers, and `frames * channels * 4` must fit within safe integer bounds.
- Both renders must have identical `sampleRate`, `channels`, and `frames`.
- `data` must be a non-empty relative path resolved against its manifest's directory. Absolute paths (POSIX or Windows), NUL bytes, path traversal outside the manifest directory (`..`), directory self-references (`.`), and symlinks escaping the manifest directory are rejected.
- Both payload files must be regular files whose exact byte sizes equal `frames * channels * 4`.
- Every sample in both payloads must be finite (`NaN`, `+Infinity`, and `-Infinity` are rejected; no `NaN` value can pass).

## Metrics

Let the first manifest (`left`) be the reference render with samples $x_0, \dots, x_{N-1}$, and the second manifest (`right`) be the compared render with samples $y_0, \dots, y_{N-1}$, where $N = \text{frames} \times \text{channels}$:

- **`sampleCount`**: Total interleaved samples $N = \text{frames} \times \text{channels}$.
- **`maxAbsoluteError`**: Raw maximum absolute sample difference, $\max_i |x_i - y_i|$.
- **`rmsError`**: Raw root-mean-square sample error, $\sqrt{\frac{1}{N} \sum_{i=0}^{N-1} (x_i - y_i)^2}$.
- **`referenceRms`**: Raw root-mean-square level of the `left` (reference) render, $\sqrt{\frac{1}{N} \sum_{i=0}^{N-1} x_i^2}$.
- **`leftPeak`**: Maximum absolute sample amplitude of the `left` render, $\max_i |x_i|$.
- **`rightPeak`**: Maximum absolute sample amplitude of the `right` render, $\max_i |y_i|$.

Accumulation is performed in double precision over fixed-size streaming chunks without spreading large sample arrays.

### Pass Criterion

Thresholds are **inclusive** and both tolerances are mandatory:

- `maxAbsoluteError <= tolerances.maxAbsoluteError`
- `rmsError <= tolerances.rmsError`

Both `maxAbsoluteError` and `rmsError` tolerances must be explicit finite nonnegative numbers (`>= 0`).

### Explicit Non-Goals

This comparator performs **no**:

- Gain matching or normalization
- Sample/time/phase offset correction or resampling
- Default or implicit error tolerances
- Fabricated derived metrics (for example, no synthetic SNR/dB values when a reference render is silent)

## API Usage

```js
import { compareRenders } from "./tools/compare-renders.mjs";

const result = compareRenders("left.json", "right.json", {
  maxAbsoluteError: 1e-5,
  rmsError: 1e-6,
});
```

- Returns a structured result object with `status` (`"pass"` or `"fail"`), `passed` (`true` or `false`), `left`, `right`, `tolerances`, `metrics`, and `checks`.
- Throws `RenderComparisonInputError` (with `.code` and `.message`) for bad inputs (invalid arguments/tolerances, malformed or mismatched metadata, unsafe `data` paths, payload size mismatches, or non-finite samples).

## CLI Usage

```bash
node tools/compare-renders.mjs <left-manifest.json> <right-manifest.json> \
  --max-absolute-error <N> \
  --rms-error <N>
```

Both `--flag value` and `--flag=value` forms are accepted. Missing, unknown, or duplicate flags and extra or missing positional arguments are refused.

### Exit Codes and Output

All invocations write structured JSON to `stdout`:

- **`0`**: Valid comparison passed both tolerances (`status: "pass"`, `passed: true`).
- **`1`**: Valid comparison completed, but one or both metrics exceeded tolerance (`status: "fail"`, `passed: false`).
- **`2`**: Bad input (`status: "error"`, `passed: false`, with `error.code` and `error.message`).

## Policy Thresholds and Verification Limits

- **Policy thresholds require real measurements.** This tool intentionally supplies no default tolerances. Any provisional or release tolerances for live/offline partition checks, native/WASM comparisons, or cross-OS comparisons must be derived from measured fixtures and recorded alongside source, compiler, and dependency hashes as required by [`docs/phase1.md`](phase1.md).
- **This tool does not qualify WASM parity by itself.** A passing comparison proves only that two supplied `f32le` render files stayed within caller-supplied numerical limits for that specific fixture. Qualifying WASM parity and Phase 1 feasibility gates still requires actual native and WASM harness renders, measured tolerances across required sample rates (48 kHz first, then 44.1 kHz), partition/scheduling checks, MIDI/recording alignment, independent Windows/Linux evidence, and human listening for audible renders.
