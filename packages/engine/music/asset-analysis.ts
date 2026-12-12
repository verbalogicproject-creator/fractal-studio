// LicenseRef-Creation-Studio-Original. Private reuse. See PROVENANCE.json.
// Our own tempo, beat and key estimation (replaces essentia.js, which is AGPL). Pure TypeScript, no dependencies.
//
// Tempo and beats: a log-compressed band spectrogram (STFT 2048, hop 10 ms), spectral flux over bands = the onset-strength
// envelope; its autocorrelation, weighted by a perceptual preference around 120 BPM (log-Gaussian), proposes candidates; each
// candidate and its double and half are refined with a comb (an impulse train of period P and phase phi, scored by the mean
// envelope under it) over a fine grid; the best weighted comb gives the tempo and the beat grid. Constant tempo is assumed,
// as it is for generated takes and loops.
//
// Key: a pitch-class profile from the peaks of a long-window STFT, tuned (a circular-mean estimate of the fractional semitone
// of the peaks, so a take up to +-50 cents off A4 = 440 is measured against its own tuning), matched to the 24 major and minor
// profiles of Temperley (2001, The Cognition of Basic Musical Structures); the margin between the best and second-best correlation is the confidence.

// ---------- FFT ----------

const twiddles = new Map<number, { cos: Float64Array; sin: Float64Array }>();
function tw(n: number) {
  let t = twiddles.get(n);
  if (!t) {
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos((2 * Math.PI * i) / n); sin[i] = -Math.sin((2 * Math.PI * i) / n); }
    twiddles.set(n, (t = { cos, sin }));
  }
  return t;
}

/** In-place radix-2 FFT of `re` + i `im` (length a power of two). */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let x = re[i]!; re[i] = re[j]!; re[j] = x; x = im[i]!; im[i] = im[j]!; im[j] = x; }
  }
  const { cos, sin } = tw(n);
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step]!, s = sin[k * step]!;
        const a = i + k, b = a + half;
        const xr = re[b]! * c - im[b]! * s, xi = re[b]! * s + im[b]! * c;
        re[b] = re[a]! - xr; im[b] = im[a]! - xi;
        re[a] = re[a]! + xr; im[a] = im[a]! + xi;
      }
    }
  }
}

/** Magnitude spectra of Hann-windowed frames of `size` every `hop` samples; `onFrame(mag (size/2 bins), frameIndex)`. */
export function stft(x: Float32Array, size: number, hop: number, onFrame: (mag: Float64Array, t: number) => void): number {
  const win = new Float64Array(size);
  for (let i = 0; i < size; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  const re = new Float64Array(size), im = new Float64Array(size), mag = new Float64Array(size / 2);
  let t = 0;
  for (let at = 0; at + size <= x.length; at += hop, t++) {
    for (let i = 0; i < size; i++) { re[i] = x[at + i]! * win[i]!; im[i] = 0; }
    fft(re, im);
    for (let i = 0; i < size / 2; i++) mag[i] = Math.hypot(re[i]!, im[i]!);
    onFrame(mag, t);
  }
  return t;
}

// ---------- tempo and beats ----------

export type TempoResult = { bpm: number; confidence: number; beats: number[] };

const FFT_SIZE = 2048;
const BANDS = 40;
/** Seconds from a frame's start to the onset it reports (the flux of a Hann window peaks when the onset is about 0.8 of the way through). */
const LAG = 0.8 * (FFT_SIZE / 44100);

/** The onset-strength envelope (one value per hop) of a signal at `sr`; `sr` should be 44100 (the hop and window assume it). */
export function onsetEnvelope(x: Float32Array, sr = 44100): { env: Float64Array; hopSeconds: number } {
  const hop = Math.round(sr / 100), size = FFT_SIZE;
  // Log-spaced band edges, 30 Hz to 11 kHz, as bin indices.
  const edges: number[] = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.min(size / 2, Math.max(1, Math.round((30 * (11000 / 30) ** (b / BANDS)) / (sr / size)))));
  let prev = new Float64Array(BANDS), cur = new Float64Array(BANDS);
  const flux: number[] = [];
  stft(x, size, hop, (mag, t) => {
    for (let b = 0; b < BANDS; b++) {
      let e = 0;
      const lo = edges[b]!, hi = Math.max(lo + 1, edges[b + 1]!);
      for (let k = lo; k < hi; k++) e += mag[k]!;
      cur[b] = Math.log1p((1000 * e) / (hi - lo));
    }
    let f = 0;
    if (t > 0) for (let b = 0; b < BANDS; b++) f += Math.max(0, cur[b]! - prev[b]!);
    flux.push(f / BANDS);
    [prev, cur] = [cur, prev];
  });
  const env = Float64Array.from(flux);
  // Remove the slow trend (a one-second moving average) and keep what rises above it.
  const w = 50, out = new Float64Array(env.length);
  let sum = 0;
  const csum = new Float64Array(env.length + 1);
  for (let i = 0; i < env.length; i++) csum[i + 1] = csum[i]! + env[i]!;
  for (let i = 0; i < env.length; i++) {
    const a = Math.max(0, i - w), b = Math.min(env.length, i + w + 1);
    out[i] = Math.max(0, env[i]! - (csum[b]! - csum[a]!) / (b - a));
    sum += out[i]!;
  }
  void sum;
  return { env: out, hopSeconds: hop / sr };
}

/** Perceptual preference for a tempo: a log-Gaussian around 120 BPM, one octave wide. */
const preference = (bpm: number) => Math.exp(-0.5 * (Math.log2(bpm / 120) / 1.0) ** 2);

function at(env: Float64Array, pos: number): number {
  if (pos < 0 || pos >= env.length - 1) return 0;
  const i = Math.floor(pos), f = pos - i;
  return env[i]! * (1 - f) + env[i + 1]! * f;
}

/** Mean envelope under a comb of period `p` frames and phase `phi`. */
function combMean(env: Float64Array, p: number, phi: number): number {
  let s = 0, n = 0;
  for (let pos = phi; pos < env.length - 1; pos += p) { s += at(env, pos); n++; }
  return n ? s / n : 0;
}

/** Best (period, phase) of a comb for a tempo near `bpm` (a +-4 % search, 0.1 % steps, phases in half-frame steps). */
function refine(env: Float64Array, bpm: number, hopSeconds: number) {
  let best = { bpm, phase: 0, mean: -1 };
  for (let r = -0.04; r <= 0.0401; r += 0.001) {
    const b = bpm * (1 + r), p = 60 / b / hopSeconds;
    for (let phi = 0; phi < p; phi += 0.5) {
      const m = combMean(env, p, phi);
      if (m > best.mean) best = { bpm: b, phase: phi, mean: m };
    }
  }
  return best;
}

/** Tempo, confidence (0..1) and beat times (seconds) of a mono signal. A signal without onsets gives bpm 0, confidence 0, no beats. */
export function analyseTempo(x: Float32Array, sr = 44100): TempoResult {
  const { env, hopSeconds } = onsetEnvelope(x, sr);
  const n = env.length;
  let total = 0;
  for (let i = 0; i < n; i++) total += env[i]!;
  const meanEnv = n ? total / n : 0;
  if (n < 300 || meanEnv < 1e-4) return { bpm: 0, confidence: 0, beats: [] };
  // Autocorrelation up to 3.2 s of lag.
  const maxLag = Math.min(n - 2, Math.round(3.2 / hopSeconds) * 4);
  const acf = new Float64Array(maxLag + 2);
  const centred = Float64Array.from(env, (v) => v - meanEnv);
  for (let l = 0; l <= maxLag + 1 && l < n; l++) {
    let s = 0;
    for (let i = 0; i + l < n; i++) s += centred[i]! * centred[i + l]!;
    acf[l] = s / (n - l);
  }
  const a0 = acf[0]! || 1;
  const acfAt = (lag: number) => {
    if (lag >= maxLag) return 0;
    const i = Math.floor(lag), f = lag - i;
    return (acf[i]! * (1 - f) + acf[i + 1]! * f) / a0;
  };
  // Candidates: local maxima of the harmonic-summed, preference-weighted autocorrelation.
  const scored: { bpm: number; s: number }[] = [];
  for (let bpm = 45; bpm <= 240; bpm += 0.5) {
    const lag = 60 / bpm / hopSeconds;
    const s = (acfAt(lag) + 0.5 * acfAt(2 * lag) + 0.33 * acfAt(3 * lag) + 0.25 * acfAt(4 * lag)) * preference(bpm);
    scored.push({ bpm, s });
  }
  const support = (bpm: number) => { const lag = 60 / bpm / hopSeconds; return acfAt(lag) + 0.5 * acfAt(2 * lag) + 0.33 * acfAt(3 * lag) + 0.25 * acfAt(4 * lag); };
  let maxSupport = 1e-12;
  for (const c of scored) maxSupport = Math.max(maxSupport, c.s / preference(c.bpm));
  const peaks = scored.filter((c, i) => i > 0 && i < scored.length - 1 && c.s > scored[i - 1]!.s && c.s >= scored[i + 1]!.s).sort((a, b) => b.s - a.s);
  const cands: number[] = [];
  for (const p of peaks) if (cands.length < 6 && cands.every((c) => Math.abs(Math.log2(c / p.bpm)) > 0.04)) cands.push(p.bpm);
  // Add each candidate's octaves (the double and the half) when they are in a playable range.
  const all = new Set<number>();
  for (const c of cands) for (const f of [1, 2, 0.5]) { const b = c * f; if (b >= 45 && b <= 240) all.add(Math.round(b * 2) / 2); }
  let best: { bpm: number; phase: number; mean: number; score: number } | undefined;
  for (const c of all) {
    const r = refine(env, c, hopSeconds);
    // The comb's excess over the mean envelope, weighted by how plausible the tempo is.
    const score = (r.mean / meanEnv - 1) * preference(r.bpm) ** 0.5 * (0.5 + 0.5 * (support(r.bpm) / maxSupport));
    if (!best || score > best.score) best = { ...r, score };
  }
  if (!best) return { bpm: 0, confidence: 0, beats: [] };
  // Octave rule: when every second pulse of a faster grid is as strong as the first ones (a kick on each beat of a fast track, no
  // weaker offbeats between), the faster grid is the beat: prefer the double while it stays playable.
  for (let again = 0; again < 2 && best.bpm * 2 <= 176; again++) {
    const d = refine(env, best.bpm * 2, hopSeconds);
    if (d.mean >= 0.8 * best.mean) best = { ...d, score: best.score }; else break;
  }
  // Confidence: how periodic the envelope is at the beat (its normalised autocorrelation near the beat lag, best of a +-3 % search).
  const lag0 = 60 / best.bpm / hopSeconds;
  let periodic = 0;
  for (let r = -0.03; r <= 0.0301; r += 0.005) periodic = Math.max(periodic, acfAt(lag0 * (1 + r)));
  const period = 60 / best.bpm;
  const duration = (n * hopSeconds);
  const beats: number[] = [];
  // The envelope peaks about 0.8 of a window after an onset enters it, so the grid is moved on by that.
  for (let t = best.phase * hopSeconds + LAG; t < duration; t += period) beats.push(Number(t.toFixed(3)));
  return { bpm: Number(best.bpm.toFixed(1)), confidence: Number(Math.min(1, Math.max(0, 2 * periodic)).toFixed(2)), beats };
}

// ---------- key ----------

const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
/** Temperley's key profiles (2001, The Cognition of Basic Musical Structures, ch. 6), tonic first. On this library they separated relative major and minor better than Krumhansl-Kessler (4/8 against 3/8 exact). */
const TP_MAJOR = [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0];
const TP_MINOR = [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0];

export type KeyResult = { key: string; scale: "major" | "minor"; strength: number; /** Tuning offset of the take in cents against A4 = 440 (-50..50). */ tuningCents: number };

function correlate(a: number[], b: number[]) {
  const n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) { sab += (a[i]! - ma) * (b[i]! - mb); saa += (a[i]! - ma) ** 2; sbb += (b[i]! - mb) ** 2; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}

/** The pitch-class profile (12 values, C first) of a signal, tuned to its own reference, and the tuning offset in cents. */
export function chroma(x: Float32Array, sr = 44100): { profile: number[]; tuningCents: number } {
  const size = 8192, hop = 4096, binHz = sr / size;
  const lo = Math.ceil(60 / binHz), hi = Math.floor(2400 / binHz);
  const peaks: { midi: number; w: number }[] = [];
  stft(x, size, hop, (mag) => {
    let top = 0;
    for (let k = lo; k <= hi; k++) top = Math.max(top, mag[k]!);
    if (top < 1e-6) return;
    for (let k = lo + 1; k < hi; k++) {
      const m = mag[k]!;
      if (m <= mag[k - 1]! || m < mag[k + 1]! || m < top * 0.05) continue;
      // Parabolic interpolation of the peak position.
      const a = Math.log(mag[k - 1]! + 1e-12), b = Math.log(m + 1e-12), c = Math.log(mag[k + 1]! + 1e-12);
      const d = (0.5 * (a - c)) / (a - 2 * b + c || 1);
      const f = (k + d) * binHz;
      peaks.push({ midi: 69 + 12 * Math.log2(f / 440), w: Math.sqrt(m / top) });
    }
  });
  if (peaks.length === 0) return { profile: new Array(12).fill(0), tuningCents: 0 };
  // Tuning: the circular mean of the peaks' fractional semitone (weighted).
  let cx = 0, cy = 0;
  for (const p of peaks) { const a = 2 * Math.PI * (p.midi - Math.round(p.midi)); cx += p.w * Math.cos(a); cy += p.w * Math.sin(a); }
  const offset = Math.atan2(cy, cx) / (2 * Math.PI); // in semitones, -0.5..0.5
  const profile = new Array(12).fill(0) as number[];
  for (const p of peaks) {
    const pc = (((Math.round(p.midi - offset) % 12) + 12) % 12);
    profile[pc]! += p.w;
  }
  return { profile, tuningCents: Number((offset * 100).toFixed(1)) };
}

/** The key of a profile and how clearly it wins (0..1: the margin over the runner-up, scaled). */
export function keyOfProfile(profile: number[]): { key: string; scale: "major" | "minor"; strength: number } {
  const scores: { pc: number; scale: "major" | "minor"; r: number }[] = [];
  for (let pc = 0; pc < 12; pc++) {
    const rotate = (p: number[]) => Array.from({ length: 12 }, (_, i) => p[(i - pc + 12) % 12]!);
    scores.push({ pc, scale: "major", r: correlate(profile, rotate(TP_MAJOR)) }, { pc, scale: "minor", r: correlate(profile, rotate(TP_MINOR)) });
  }
  scores.sort((a, b) => b.r - a.r);
  const [a, b] = [scores[0]!, scores[1]!];
  const margin = a.r - b.r;
  return { key: NAMES[a.pc]!, scale: a.scale, strength: Number(Math.min(1, Math.max(0, a.r > 0 ? 0.5 * a.r + 3 * margin : 0)).toFixed(2)) };
}

export function analyseKey(x: Float32Array, sr = 44100): KeyResult {
  const { profile, tuningCents } = chroma(x, sr);
  return { ...keyOfProfile(profile), tuningCents };
}
