// Modified by Cutroom to add the denoise DSP processor shared by AudioWorklet and in-process Node rendering.
/** Pure-JS DSP factories shared by the browser AudioWorklet module and Node renderer. */

import {
  createTruePeakDsp,
  type AudioFxDspFactory,
  type AudioFxDspProcessor,
} from "./audioFxTruePeak.js";

const dbToLin = (db: number): number => Math.pow(10, db / 20);
const LN10_OVER_20 = Math.LN10 / 20;
const dbToLinFast = (db: number): number => Math.exp(db * LN10_OVER_20);

function numOpt(opts: Record<string, unknown>, key: string, fallback: number): number {
  const v = opts[key];
  return typeof v === "number" ? v : fallback;
}

function mapSamples(
  inputs: readonly Float32Array[],
  outputs: readonly Float32Array[],
  fn: (ch: number, x: number) => number,
): void {
  for (let ch = 0; ch < inputs.length; ch++) {
    const inp = inputs[ch];
    const out = outputs[ch];
    if (!inp || !out) continue;
    for (let n = 0; n < inp.length; n++) out[n] = fn(ch, inp[n]!);
  }
}

class EnvBank {
  a = 0;
  r = 0;
  private values: number[] = [];
  private readonly sampleRate: number;

  constructor(sampleRate: number, attackMs: number, releaseMs: number) {
    this.sampleRate = sampleRate;
    this.set(attackMs, releaseMs);
  }

  set(attackMs: number, releaseMs: number): void {
    this.a = Math.exp(-1 / (this.sampleRate * Math.max(1e-5, attackMs / 1000)));
    this.r = Math.exp(-1 / (this.sampleRate * Math.max(1e-5, releaseMs / 1000)));
  }

  push(ch: number, x: number): number {
    const prev = this.values[ch] ?? 0;
    const m = Math.abs(x);
    const c = m > prev ? this.a : this.r;
    const next = m + c * (prev - m);
    this.values[ch] = next;
    return next;
  }
}

function kneeGain(envDb: number, thresholdDb: number, ratio: number, kneeDb: number): number {
  const over = envDb - thresholdDb;
  if (kneeDb > 0 && over > -kneeDb && over < kneeDb) {
    const t = (over + kneeDb) / (2 * kneeDb);
    return -((1 - 1 / ratio) * kneeDb * t * t);
  }
  return over > 0 ? -(over * (1 - 1 / ratio)) : 0;
}

function createCompressorDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const env = new EnvBank(sampleRate, numOpt(params, "attack", 20), numOpt(params, "release", 250));
  return {
    update(next) {
      params = { ...params, ...next };
      env.set(numOpt(params, "attack", 20), numOpt(params, "release", 250));
    },
    process(inputs, outputs) {
      const makeup = dbToLin(numOpt(params, "makeup", 0));
      const mix = numOpt(params, "mix", 1);
      const kneeDb = 20 * Math.log10(Math.max(1.0001, numOpt(params, "knee", 2.83)));
      const thresholdDb = numOpt(params, "threshold", -24);
      const ratio = numOpt(params, "ratio", 4);
      const kneeStartLin = dbToLin(thresholdDb - kneeDb);
      const dry = 1 - mix;
      mapSamples(inputs, outputs, (ch, x) => {
        const level = env.push(ch, x);
        if (level <= kneeStartLin) return x * makeup * mix + x * dry;
        const g = dbToLinFast(kneeGain(20 * Math.log10(level), thresholdDb, ratio, kneeDb));
        return x * g * makeup * mix + x * dry;
      });
    },
  };
}

function createLimiterDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const env = new EnvBank(sampleRate, numOpt(params, "attack", 5), numOpt(params, "release", 50));
  return {
    update(next) {
      params = { ...params, ...next };
      env.set(numOpt(params, "attack", 5), numOpt(params, "release", 50));
    },
    process(inputs, outputs) {
      const ceiling = dbToLin(numOpt(params, "limit", -1));
      const outGain = dbToLin(numOpt(params, "level_out", 0));
      mapSamples(inputs, outputs, (ch, x) => {
        const level = env.push(ch, x);
        const g = level > ceiling ? ceiling / level : 1;
        return x * g * outGain;
      });
    },
  };
}

function gateTargetGain(level: number, threshold: number, floor: number, ratio: number): number {
  if (level >= threshold) return 1;
  const under = level > 1e-9 ? threshold / level : 1e9;
  const target = Math.max(floor, 1 / Math.pow(under, ratio - 1));
  return Number.isFinite(target) ? target : floor;
}

function createGateDsp(sampleRate: number, options: Record<string, unknown>): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const env = new EnvBank(sampleRate, numOpt(params, "attack", 1), numOpt(params, "release", 100));
  const gains: number[] = [];
  return {
    update(next) {
      params = { ...params, ...next };
      env.set(numOpt(params, "attack", 1), numOpt(params, "release", 100));
    },
    process(inputs, outputs) {
      const threshold = dbToLin(numOpt(params, "threshold", -35));
      const floor = dbToLin(numOpt(params, "range", -24));
      const ratio = numOpt(params, "ratio", 10);
      mapSamples(inputs, outputs, (ch, x) => {
        const target = gateTargetGain(env.push(ch, x), threshold, floor, ratio);
        const held = gains[ch] ?? 1;
        const c = target < held ? env.r : env.a;
        const smoothed = target + c * (held - target);
        gains[ch] = smoothed;
        return x * smoothed;
      });
    },
  };
}

const DN_N = 512;
const DN_HOP = 128;
const DN_BINS = DN_N / 2 + 1;
/** Samples between a sample entering the denoiser and leaving it: one whole frame. */
export const DENOISE_LATENCY_SAMPLES = DN_N;
/**
 * The floor's history is eight 200 ms sub-windows. At 48 kHz each is exactly 75
 * hops, so a render that starts on any whole second rotates them on the same
 * grid as one that starts at zero, and after a few seconds both output the same
 * samples. That lets a range export start near its range.
 */
const DN_WINDOW_SECONDS = 1.6;
const DN_SUBWINDOWS = 8;
/** How long a floor outlasts the sound it came from, so a gap between clips does not forget the room. */
const DN_MEMORY_SECONDS = 60;
/** Input a render needs ahead of a range to hold the same floor: the memory, and time to settle before it. */
export const DENOISE_WARMUP_SECONDS = DN_MEMORY_SECONDS + 2;
/** Noise power is a lower bound tracked on a smoothed spectrum; this lifts it back to the mean. */
const DN_BIAS = 2;
/** Decision-directed weight: how much of the last frame's clean estimate carries into this one. */
const DN_CARRY = 0.98;

const dnWindow = new Float64Array(DN_N);
for (let n = 0; n < DN_N; n++) dnWindow[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / DN_N);
// A Hann window applied on the way in and on the way out sums to 1.5 at hop N/4.
const DN_SCALE = 1 / (1.5 * DN_N);
const dnRev = new Uint16Array(DN_N);
for (let i = 0, j = 0; i < DN_N; i++) {
  dnRev[i] = j;
  let bit = DN_N >> 1;
  for (; j & bit; bit >>= 1) j ^= bit;
  j ^= bit;
}
const dnCos = new Float64Array(DN_N / 2);
const dnSin = new Float64Array(DN_N / 2);
for (let k = 0; k < DN_N / 2; k++) {
  dnCos[k] = Math.cos((2 * Math.PI * k) / DN_N);
  dnSin[k] = -Math.sin((2 * Math.PI * k) / DN_N);
}

/** In-place radix-2 FFT; a sign of -1 runs the inverse, without its 1/N. */
function dnFft(re: Float64Array, im: Float64Array, sign: number): void {
  for (let i = 0; i < DN_N; i++) {
    const j = dnRev[i]!;
    if (i < j) {
      let t = re[i]!;
      re[i] = re[j]!;
      re[j] = t;
      t = im[i]!;
      im[i] = im[j]!;
      im[j] = t;
    }
  }
  for (let len = 2; len <= DN_N; len <<= 1) {
    const half = len >> 1;
    const step = DN_N / len;
    for (let i = 0; i < DN_N; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = dnCos[k * step]!;
        const wi = sign * dnSin[k * step]!;
        const a = i + k;
        const b = a + half;
        const vr = re[b]! * wr - im[b]! * wi;
        const vi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - vr;
        im[b] = im[a]! - vi;
        re[a] = re[a]! + vr;
        im[a] = im[a]! + vi;
      }
    }
  }
}

/**
 * Spectral noise reduction. Each bin's noise floor is the lowest smoothed power
 * it held over the last 1.6 s of sound, a Wiener gain removes the share that floor
 * explains, never by more than Reduction, and the gain rises over one hop (under
 * 3 ms) and falls over 80 ms so onsets and consonant releases keep their level
 * and word tails fade with the room.
 * Channels share one gain per bin, so a stereo image does not wander.
 *
 * Output runs one frame behind the input whatever the block size, which is
 * the latency the render trims (DENOISE_LATENCY_SAMPLES).
 */
class DenoiseDsp implements AudioFxDspProcessor {
  private params: Record<string, unknown>;
  private readonly rise: number;
  private readonly fall: number;
  private readonly smoothing: number;
  private readonly subLength: number;
  private readonly memory: number;
  private readonly settled: number;
  private subFrames = 0;
  private readonly power = new Float64Array(DN_BINS);
  private readonly smoothed = new Float64Array(DN_BINS);
  private readonly current = new Float64Array(DN_BINS).fill(Infinity);
  private readonly past = Array.from({ length: DN_SUBWINDOWS }, () => ({
    lowest: new Float64Array(DN_BINS).fill(Infinity),
    age: 0,
  }));
  private readonly gain = new Float64Array(DN_BINS).fill(1);
  private readonly clean = new Float64Array(DN_BINS);
  private readonly re: Float64Array[] = [];
  private readonly im: Float64Array[] = [];
  private inputs: Float64Array[] = [];
  private outputs: Float64Array[] = [];
  private at = 0;
  private filled = 0;
  private heard = 0;

  constructor(sampleRate: number, options: Record<string, unknown>) {
    this.params = { ...options };
    const hopSeconds = DN_HOP / sampleRate;
    this.rise = Math.exp(-1);
    this.fall = Math.exp(-hopSeconds / 0.08);
    this.smoothing = Math.exp(-hopSeconds / 0.025);
    // One frame's power is far below the mean in some bins; the smoothing needs a few to even that out.
    this.settled = DN_N / DN_HOP + Math.ceil(0.075 / hopSeconds);
    this.subLength = Math.ceil(DN_WINDOW_SECONDS / hopSeconds / DN_SUBWINDOWS);
    this.memory = Math.floor(DN_MEMORY_SECONDS / (this.subLength * hopSeconds));
  }

  update(next: Record<string, unknown>): void {
    this.params = { ...this.params, ...next };
  }

  /** Drops the signal in flight on a seek; the room's noise floor is kept. */
  reset(): void {
    this.inputs = [];
    this.outputs = [];
    this.at = 0;
    this.filled = 0;
    this.heard = 0;
  }

  private frame(channels: number): void {
    const power = this.power;
    power.fill(0);
    let newest = 0;
    for (let ch = 0; ch < channels; ch++) {
      const inp = this.inputs[ch]!;
      const re = this.re[ch]!;
      const im = this.im[ch]!;
      for (let n = 0; n < DN_N; n++) {
        const x = inp[(this.at + n) % DN_N]!;
        if (n >= DN_N - DN_HOP) newest += x * x;
        re[n] = x * dnWindow[n]!;
        im[n] = 0;
      }
      dnFft(re, im, 1);
      for (let k = 0; k < DN_BINS; k++) power[k] = power[k]! + re[k]! * re[k]! + im[k]! * im[k]!;
    }
    if (++this.subFrames >= this.subLength) {
      this.subFrames = 0;
      for (const sub of this.past) if (++sub.age > this.memory) sub.lowest.fill(Infinity);
      if (this.current[0]! < Infinity) {
        const oldest = this.past.shift()!;
        oldest.lowest.set(this.current);
        oldest.age = 0;
        this.past.push(oldest);
        this.current.fill(Infinity);
      }
    }
    // Digital silence (before the first clip, in a gap, or a ring a seek just
    // cleared) is not the room: the floor learns only from settled frames of sound.
    this.heard = newest > 1e-12 ? this.heard + 1 : 0;
    const learning = this.heard >= this.settled;
    const primed = this.heard === DN_N / DN_HOP;
    const floor = dbToLin(-numOpt(this.params, "reduction", 12));
    const { smoothed, current, past, gain, clean } = this;
    // Half a window of sound must be heard before the floor is trusted, so a
    // track that opens on a word does not take the word for the room.
    const trusted = past.filter((sub) => sub.lowest[0]! < Infinity).length >= DN_SUBWINDOWS / 2;
    for (let k = 0; k < DN_BINS; k++) {
      const p = power[k]!;
      smoothed[k] = primed ? p : p + this.smoothing * (smoothed[k]! - p);
      if (learning && smoothed[k]! < current[k]!) current[k] = smoothed[k]!;
      let lowest = current[k]!;
      for (let s = 0; s < DN_SUBWINDOWS; s++) {
        const v = past[s]!.lowest[k]!;
        if (v < lowest) lowest = v;
      }
      let target = 1;
      if (trusted) {
        const noise = Math.max(DN_BIAS * lowest, 1e-30);
        const prior =
          DN_CARRY * (clean[k]! / noise) + (1 - DN_CARRY) * Math.max(p / noise - 1, 0);
        target = prior / (1 + prior);
        clean[k] = target * target * p;
        if (target < floor) target = floor;
      }
      const c = target > gain[k]! ? this.rise : this.fall;
      gain[k] = target + c * (gain[k]! - target);
    }
    for (let ch = 0; ch < channels; ch++) {
      const re = this.re[ch]!;
      const im = this.im[ch]!;
      const out = this.outputs[ch]!;
      for (let k = 0; k < DN_BINS; k++) {
        const g = gain[k]!;
        re[k] = re[k]! * g;
        im[k] = im[k]! * g;
        if (k > 0 && k < DN_N / 2) {
          re[DN_N - k] = re[DN_N - k]! * g;
          im[DN_N - k] = im[DN_N - k]! * g;
        }
      }
      dnFft(re, im, -1);
      for (let n = 0; n < DN_N; n++) {
        const idx = (this.at + n) % DN_N;
        out[idx] = out[idx]! + re[n]! * dnWindow[n]! * DN_SCALE;
      }
    }
  }

  process(inputs: readonly Float32Array[], outputs: readonly Float32Array[]): void {
    const channels = inputs.length;
    if (channels === 0) return;
    for (let ch = 0; ch < channels; ch++) {
      if (this.inputs[ch]) continue;
      this.inputs[ch] = new Float64Array(DN_N);
      this.outputs[ch] = new Float64Array(DN_N);
      this.re[ch] ??= new Float64Array(DN_N);
      this.im[ch] ??= new Float64Array(DN_N);
    }
    // A channel that drops out starts clean when it returns instead of replaying what it held.
    this.inputs.length = channels;
    this.outputs.length = channels;
    const frames = inputs[0]?.length ?? 0;
    for (let n = 0; n < frames; n++) {
      for (let ch = 0; ch < channels; ch++) {
        const out = this.outputs[ch]!;
        outputs[ch]![n] = out[this.at]!;
        out[this.at] = 0;
        this.inputs[ch]![this.at] = inputs[ch]![n]!;
      }
      this.at = (this.at + 1) % DN_N;
      if (++this.filled === DN_HOP) {
        this.filled = 0;
        this.frame(channels);
      }
    }
  }
}

function createDenoiseDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  return new DenoiseDsp(sampleRate, options);
}

function bitcrushChannel(
  inp: Float32Array,
  out: Float32Array,
  ch: number,
  holds: number[],
  held: number[],
  start: number,
  levels: number,
  step: number,
  mix: number,
): void {
  if (held[ch] === undefined) held[ch] = Math.round(inp[0]! * levels) / levels;
  if (holds[ch] === undefined) holds[ch] = start % step;
  let hold = holds[ch]!;
  let sample = held[ch]!;
  for (let n = 0; n < inp.length; n++) {
    const x = inp[n]!;
    if (hold === 0) sample = Math.round(x * levels) / levels;
    out[n] = sample * mix + x * (1 - mix);
    hold = (hold + 1) % step;
  }
  holds[ch] = hold;
  held[ch] = sample;
}

function createBitcrushDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  let params: Record<string, unknown> = { ...options };
  const holds: number[] = [];
  const held: number[] = [];
  const start = Math.round(numOpt(params, "__hfElapsed", 0) * sampleRate);
  return {
    update(next) {
      params = { ...params, ...next };
    },
    process(inputs, outputs) {
      const levels = Math.pow(2, numOpt(params, "bits", 8) - 1);
      const step = Math.max(1, Math.round(numOpt(params, "samples", 1)));
      const mix = numOpt(params, "mix", 1);
      for (let ch = 0; ch < inputs.length; ch++) {
        const inp = inputs[ch];
        const out = outputs[ch];
        if (!inp || !out) continue;
        bitcrushChannel(inp, out, ch, holds, held, start, levels, step, mix);
      }
    },
  };
}

function readTap(ring: Float32Array, write: number, delaySamples: number): number {
  const len = ring.length;
  const pos = (write - 1 - delaySamples + len) % len;
  const i0 = Math.floor(pos);
  const frac = pos - i0;
  const i1 = (i0 + 1) % len;
  return ring[i0]! * (1 - frac) + ring[i1]! * frac;
}

function xfade(phase: number): number {
  return Math.sin(Math.PI * phase);
}

class PitchshiftDsp implements AudioFxDspProcessor {
  private readonly grain: number;
  private readonly ringLen: number;
  private readonly buf: Float32Array[] = [];
  private readonly wetCoef: number;
  private params: Record<string, unknown>;
  private write = 0;
  private phase: number;
  private filled = 0;
  private wet = 0;

  constructor(sampleRate: number, options: Record<string, unknown>) {
    this.params = { ...options };
    this.grain = Math.round(sampleRate * 0.1);
    this.ringLen = this.grain * 2;
    const ratio0 = Math.pow(
      2,
      Math.max(-12, Math.min(12, numOpt(this.params, "semitones", 0))) / 12,
    );
    const turns = numOpt(this.params, "__hfElapsed", 0) * sampleRate * ((1 - ratio0) / this.grain);
    this.phase = turns - Math.floor(turns);
    this.wetCoef = Math.exp(-1 / (sampleRate * 0.015));
  }

  update(next: Record<string, unknown>): void {
    this.params = { ...this.params, ...next };
  }

  private ensureBuffers(chans: number): void {
    for (let ch = this.buf.length; ch < chans; ch++) {
      this.buf[ch] = new Float32Array(this.ringLen);
    }
  }

  private runBypass(
    inputs: readonly Float32Array[],
    outputs: readonly Float32Array[],
    n: number,
  ): void {
    this.wet = 0;
    for (let s = 0; s < n; s++) {
      for (let ch = 0; ch < inputs.length; ch++) {
        const x = inputs[ch]![s]!;
        this.buf[ch]![this.write] = x;
        outputs[ch]![s] = x;
      }
      this.write = (this.write + 1) % this.ringLen;
    }
    this.filled = Math.min(this.grain, this.filled + n);
  }

  private stepShifted(
    inputs: readonly Float32Array[],
    outputs: readonly Float32Array[],
    s: number,
    inc: number,
    wetTarget: number,
  ): void {
    this.phase += inc;
    this.phase -= Math.floor(this.phase);
    const phaseB = (this.phase + 0.5) % 1;
    const gA = xfade(this.phase);
    const gB = xfade(phaseB);
    const warm = this.filled >= this.grain ? 1 : this.filled / this.grain;
    this.wet = wetTarget + this.wetCoef * (this.wet - wetTarget);
    const wetMix = this.wet * warm;
    for (let ch = 0; ch < inputs.length; ch++) {
      const ring = this.buf[ch]!;
      const x = inputs[ch]![s]!;
      ring[this.write] = x;
      const wetSample =
        readTap(ring, this.write, this.phase * this.grain) * gA +
        readTap(ring, this.write, phaseB * this.grain) * gB;
      outputs[ch]![s] = x * (1 - wetMix) + wetSample * wetMix;
    }
    this.write = (this.write + 1) % this.ringLen;
    if (this.filled < this.grain) this.filled++;
  }

  process(inputs: readonly Float32Array[], outputs: readonly Float32Array[]): void {
    const semitones = Math.max(-12, Math.min(12, numOpt(this.params, "semitones", 0)));
    const mix = Math.max(0, Math.min(1, numOpt(this.params, "mix", 1)));
    const n = inputs[0]?.length ?? 0;
    this.ensureBuffers(inputs.length);
    const wetTarget = semitones === 0 ? 0 : mix;
    if (wetTarget === 0 && this.wet < 1e-4) {
      this.runBypass(inputs, outputs, n);
      return;
    }
    const inc = (1 - Math.pow(2, semitones / 12)) / this.grain;
    for (let s = 0; s < n; s++) this.stepShifted(inputs, outputs, s, inc, wetTarget);
  }
}

function createPitchshiftDsp(
  sampleRate: number,
  options: Record<string, unknown>,
): AudioFxDspProcessor {
  return new PitchshiftDsp(sampleRate, options);
}

/** Ordered map of all AudioWorklet processor factories. */
export const WORKLET_PROCESSOR_FACTORIES: ReadonlyArray<readonly [string, AudioFxDspFactory]> = [
  ["hf-compressor", createCompressorDsp],
  ["hf-limiter", createLimiterDsp],
  ["hf-gate", createGateDsp],
  ["hf-denoise", createDenoiseDsp],
  ["hf-bitcrush", createBitcrushDsp],
  ["hf-pitchshift", createPitchshiftDsp],
  ["hf-truepeak", createTruePeakDsp],
];
