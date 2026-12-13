// Modified by Cutroom to add the denoise worklet.
import { TRUE_PEAK_WORKLET_SOURCE } from "./audioFxTruePeak.js";

const DENOISE_FRAME = 512;
const DENOISE_HOP = 128;
/** Samples between a sample entering the denoiser and leaving it: one whole frame. */
export const DENOISE_LATENCY_SAMPLES = DENOISE_FRAME;

/**
 * AudioWorklet processors for the effects Web Audio has no native node for.
 *
 * Each one targets the behaviour of its FFmpeg counterpart rather than of any
 * particular plugin, because the render is FFmpeg and preview only earns its
 * keep by predicting the render. How closely each lands is measured, not
 * assumed — see the preview/render parity harness.
 *
 * Kept as a source string so it can be registered from a Blob URL without a
 * separate bundled asset, which keeps the studio's build unchanged.
 */
const AUDIO_FX_WORKLET_SOURCE =
  `
const dbToLin = (db) => Math.pow(10, db / 20);

/**
 * One-pole envelope followers, one per channel.
 *
 * Per channel matters: the followers advance once per sample, so a single shared
 * follower stepped once per channel per sample. On stereo that ran a 20 ms attack
 * as 10 ms, and gave the right channel a gain computed from an envelope that had
 * already traversed the left, so the two channels ducked by different amounts
 * from the same input and the image pumped.
 */
class EnvBank {
  constructor(attackMs, releaseMs) { this.set(attackMs, releaseMs); this.values = []; }
  set(attackMs, releaseMs) {
    this.a = Math.exp(-1 / (sampleRate * Math.max(1e-5, attackMs / 1000)));
    this.r = Math.exp(-1 / (sampleRate * Math.max(1e-5, releaseMs / 1000)));
  }
  push(ch, x) {
    const prev = this.values[ch] ?? 0;
    const m = Math.abs(x);
    const c = m > prev ? this.a : this.r;
    const next = m + c * (prev - m);
    this.values[ch] = next;
    return next;
  }
}

/** Soft-knee gain computer in dB, matching acompressor's shape. */
function kneeGain(envDb, thresholdDb, ratio, kneeDb) {
  const over = envDb - thresholdDb;
  if (kneeDb > 0 && over > -kneeDb && over < kneeDb) {
    const t = (over + kneeDb) / (2 * kneeDb);
    return -((1 - 1 / ratio) * kneeDb * t * t);
  }
  return over > 0 ? -(over * (1 - 1 / ratio)) : 0;
}

// log10/exp per sample is the single most expensive thing a dynamics processor
// can do on the audio thread, and every sample below the knee needs neither:
// its gain is exactly unity. Comparing envelopes in the linear domain lets the
// quiet majority of samples skip the transcendentals entirely.
const LN10_OVER_20 = Math.LN10 / 20;
const dbToLinFast = (db) => Math.exp(db * LN10_OVER_20);

class HfCompressor extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.p = o.processorOptions || {};
    this.env = new EnvBank(this.p.attack ?? 20, this.p.release ?? 250);
    this.port.onmessage = (e) => {
      if (e.data && e.data.__hfDispose) { this.dead = true; return; }
      this.p = { ...this.p, ...e.data };
      this.env.set(this.p.attack ?? 20, this.p.release ?? 250);
    };
  }
  process(inputs, outputs) {
    if (this.dead) return false;
    const i = inputs[0], o = outputs[0];
    if (!i || !i.length) return true;
    const p = this.p;
    const makeup = dbToLin(p.makeup ?? 0);
    const mix = p.mix ?? 1;
    // Knee is expressed as a ratio in FFmpeg; convert to dB width.
    const kneeDb = 20 * Math.log10(Math.max(1.0001, p.knee ?? 2.83));
    const thresholdDb = p.threshold ?? -24;
    const ratio = p.ratio ?? 4;
    // Below this the gain computer returns unity, so the sample needs no
    // logarithm at all.
    const kneeStartLin = dbToLin(thresholdDb - kneeDb);
    const dry = 1 - mix;
    for (let ch = 0; ch < i.length; ch++) {
      const inp = i[ch], out = o[ch];
      for (let n = 0; n < inp.length; n++) {
        const x = inp[n];
        // Per-channel follower, and the sub-knee shortcut: below the knee the
        // gain is exactly unity, so the sample needs no logarithm at all.
        const env = this.env.push(ch, x);
        if (env <= kneeStartLin) {
          out[n] = x * makeup * mix + x * dry;
          continue;
        }
        const envDb = 20 * Math.log10(env);
        const g = dbToLinFast(kneeGain(envDb, thresholdDb, ratio, kneeDb));
        out[n] = x * g * makeup * mix + x * dry;
      }
    }
    return true;
  }
}
registerProcessor("hf-compressor", HfCompressor);

class HfLimiter extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.p = o.processorOptions || {};
    this.env = new EnvBank(this.p.attack ?? 5, this.p.release ?? 50);
    this.port.onmessage = (e) => {
      if (e.data && e.data.__hfDispose) { this.dead = true; return; }
      this.p = { ...this.p, ...e.data };
      this.env.set(this.p.attack ?? 5, this.p.release ?? 50);
    };
  }
  process(inputs, outputs) {
    if (this.dead) return false;
    const i = inputs[0], o = outputs[0];
    if (!i || !i.length) return true;
    const ceiling = dbToLin(this.p.limit ?? -1);
    const outGain = dbToLin(this.p.level_out ?? 0);
    for (let ch = 0; ch < i.length; ch++) {
      const inp = i[ch], out = o[ch];
      for (let n = 0; n < inp.length; n++) {
        const x = inp[n];
        const env = this.env.push(ch, x);
        // Only ever attenuate: a limiter that can raise level is a compressor.
        const g = env > ceiling ? ceiling / env : 1;
        out[n] = x * g * outGain;
      }
    }
    return true;
  }
}
registerProcessor("hf-limiter", HfLimiter);

class HfGate extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.p = o.processorOptions || {};
    this.env = new EnvBank(this.p.attack ?? 1, this.p.release ?? 100);
    this.gains = [];
    this.port.onmessage = (e) => {
      if (e.data && e.data.__hfDispose) { this.dead = true; return; }
      this.p = { ...this.p, ...e.data };
      this.env.set(this.p.attack ?? 1, this.p.release ?? 100);
    };
  }
  process(inputs, outputs) {
    if (this.dead) return false;
    const i = inputs[0], o = outputs[0];
    if (!i || !i.length) return true;
    const p = this.p;
    const threshold = dbToLin(p.threshold ?? -35);
    const floor = dbToLin(p.range ?? -24);
    const ratio = p.ratio ?? 10;
    // Knee is declared in the registry as a ratio, like the compressor's; a
    // hard threshold ignored it and chattered on material sitting right at the
    // gate point.
    const kneeDb = 20 * Math.log10(Math.max(1.0001, p.knee ?? 2.83));
    const kneeLin = dbToLin((p.threshold ?? -35) + kneeDb);
    for (let ch = 0; ch < i.length; ch++) {
      const inp = i[ch], out = o[ch];
      for (let n = 0; n < inp.length; n++) {
        const x = inp[n];
        const env = this.env.push(ch, x);
        let target = 1;
        // Above the threshold the gate is fully open; skip the pow entirely.
        if (env < threshold) {
          const under = env > 1e-9 ? threshold / env : 1e9;
          target = Math.max(floor, 1 / Math.pow(under, ratio - 1));
          if (!isFinite(target)) target = floor;
        }
        // Smooth toward the target so the gate does not click on every sample.
        const held = this.gains[ch] ?? 1;
        const c = target < held ? this.env.r : this.env.a;
        const smoothed = target + c * (held - target);
        this.gains[ch] = smoothed;
        out[n] = x * smoothed;
      }
    }
    return true;
  }
}
registerProcessor("hf-gate", HfGate);

const DN_N = ${DENOISE_FRAME};
const DN_HOP = ${DENOISE_HOP};
const DN_BINS = DN_N / 2 + 1;
/**
 * The floor's history is eight 200 ms sub-windows. At 48 kHz each is exactly 75
 * hops, so a render that starts on any whole second rotates them on the same
 * grid as one that starts at zero, and after a few seconds both output the same
 * samples. That lets a range export start near its range.
 */
const DN_WINDOW_SECONDS = 1.6;
const DN_SUBWINDOWS = 8;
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
function dnFft(re, im, sign) {
  for (let i = 0; i < DN_N; i++) {
    const j = dnRev[i];
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= DN_N; len <<= 1) {
    const half = len >> 1, step = DN_N / len;
    for (let i = 0; i < DN_N; i += len) {
      for (let k = 0; k < half; k++) {
        const wr = dnCos[k * step], wi = sign * dnSin[k * step];
        const a = i + k, b = a + half;
        const vr = re[b] * wr - im[b] * wi;
        const vi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - vr; im[b] = im[a] - vi;
        re[a] += vr; im[a] += vi;
      }
    }
  }
}

/**
 * Spectral noise reduction. Each bin's noise floor is the lowest smoothed power
 * it held over the last 1.6 s, a Wiener gain removes the share that floor
 * explains, never by more than Reduction, and the gain rises over one hop (under
 * 3 ms) and falls over 80 ms so onsets and consonant releases keep their level
 * and word tails fade with the room.
 * Channels share one gain per bin, so a stereo image does not wander.
 *
 * Output runs one frame behind the input whatever the block size, which is
 * the latency the render trims (DENOISE_LATENCY_SAMPLES).
 */
class HfDenoise extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.p = o.processorOptions || {};
    const hopSeconds = DN_HOP / sampleRate;
    this.rise = Math.exp(-1);
    this.fall = Math.exp(-hopSeconds / 0.08);
    this.smoothing = Math.exp(-hopSeconds / 0.025);
    this.subLength = Math.ceil(DN_WINDOW_SECONDS / hopSeconds / DN_SUBWINDOWS);
    this.subFrames = 0;
    this.power = new Float64Array(DN_BINS);
    this.smoothed = new Float64Array(DN_BINS);
    this.current = new Float64Array(DN_BINS).fill(Infinity);
    this.past = Array.from({ length: DN_SUBWINDOWS }, () => new Float64Array(DN_BINS).fill(Infinity));
    this.gain = new Float64Array(DN_BINS).fill(1);
    this.clean = new Float64Array(DN_BINS);
    this.re = [];
    this.im = [];
    this.clear();
    this.port.onmessage = (e) => {
      if (e.data && e.data.__hfDispose) { this.dead = true; return; }
      if (e.data && e.data.__hfReset) { this.clear(); return; }
      this.p = { ...this.p, ...e.data };
    };
  }
  /** Drops the signal in flight on a seek; the room's noise floor is kept. */
  clear() {
    this.inputs = [];
    this.outputs = [];
    this.at = 0;
    this.filled = 0;
    this.heard = 0;
  }
  frame(channels) {
    const power = this.power;
    power.fill(0);
    let newest = 0;
    for (let ch = 0; ch < channels; ch++) {
      const inp = this.inputs[ch], re = this.re[ch], im = this.im[ch];
      for (let n = 0; n < DN_N; n++) {
        const x = inp[(this.at + n) % DN_N];
        if (n >= DN_N - DN_HOP) newest += x * x;
        re[n] = x * dnWindow[n];
        im[n] = 0;
      }
      dnFft(re, im, 1);
      for (let k = 0; k < DN_BINS; k++) power[k] += re[k] * re[k] + im[k] * im[k];
    }
    if (++this.subFrames >= this.subLength) {
      this.subFrames = 0;
      const oldest = this.past.shift();
      oldest.set(this.current);
      this.past.push(oldest);
      this.current.fill(Infinity);
    }
    // Digital silence (before the first clip, in a gap, or a ring a seek just
    // cleared) is not the room: the floor learns only from a whole frame of sound.
    this.heard = newest > 1e-12 ? this.heard + 1 : 0;
    const learning = this.heard >= DN_N / DN_HOP;
    const primed = this.heard === DN_N / DN_HOP;
    const floor = dbToLin(-(this.p.reduction ?? 12));
    const { smoothed, current, past, gain, clean } = this;
    // Half a window of sound must be heard before the floor is trusted, so a
    // track that opens on a word does not take the word for the room.
    const trusted = past.filter((sub) => sub[0] < Infinity).length >= DN_SUBWINDOWS / 2;
    for (let k = 0; k < DN_BINS; k++) {
      smoothed[k] = primed ? power[k] : power[k] + this.smoothing * (smoothed[k] - power[k]);
      if (learning && smoothed[k] < current[k]) current[k] = smoothed[k];
      let lowest = current[k];
      for (let s = 0; s < DN_SUBWINDOWS; s++) if (past[s][k] < lowest) lowest = past[s][k];
      let target = 1;
      if (trusted) {
        const noise = Math.max(DN_BIAS * lowest, 1e-30);
        const prior = DN_CARRY * (clean[k] / noise) + (1 - DN_CARRY) * Math.max(power[k] / noise - 1, 0);
        target = prior / (1 + prior);
        clean[k] = target * target * power[k];
        if (target < floor) target = floor;
      }
      const c = target > gain[k] ? this.rise : this.fall;
      gain[k] = target + c * (gain[k] - target);
    }
    for (let ch = 0; ch < channels; ch++) {
      const re = this.re[ch], im = this.im[ch], out = this.outputs[ch];
      for (let k = 0; k < DN_BINS; k++) {
        re[k] *= gain[k]; im[k] *= gain[k];
        if (k > 0 && k < DN_N / 2) { re[DN_N - k] *= gain[k]; im[DN_N - k] *= gain[k]; }
      }
      dnFft(re, im, -1);
      for (let n = 0; n < DN_N; n++) out[(this.at + n) % DN_N] += re[n] * dnWindow[n] * DN_SCALE;
    }
  }
  process(inputs, outputs) {
    if (this.dead) return false;
    const i = inputs[0], o = outputs[0];
    if (!i || !i.length) return true;
    const channels = i.length;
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
    for (let n = 0; n < i[0].length; n++) {
      for (let ch = 0; ch < channels; ch++) {
        const out = this.outputs[ch];
        o[ch][n] = out[this.at];
        out[this.at] = 0;
        this.inputs[ch][this.at] = i[ch][n];
      }
      this.at = (this.at + 1) % DN_N;
      if (++this.filled === DN_HOP) {
        this.filled = 0;
        this.frame(channels);
      }
    }
    return true;
  }
}
registerProcessor("hf-denoise", HfDenoise);

class HfBitcrush extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.p = o.processorOptions || {};
    this.holds = [];
    this.held = [];
    this.start = Math.round((this.p.__hfElapsed ?? 0) * sampleRate);
    this.port.onmessage = (e) => {
      if (e.data && e.data.__hfDispose) { this.dead = true; return; }
      this.p = { ...this.p, ...e.data };
    };
  }
  process(inputs, outputs) {
    if (this.dead) return false;
    const i = inputs[0], o = outputs[0];
    if (!i || !i.length) return true;
    const p = this.p;
    const levels = Math.pow(2, (p.bits ?? 8) - 1);
    const step = Math.max(1, Math.round(p.samples ?? 1));
    const mix = p.mix ?? 1;
    for (let ch = 0; ch < i.length; ch++) {
      const inp = i[ch], out = o[ch];
      // Primed from the input: a counter seeded mid-hold would otherwise play 0 until it wraps.
      if (this.held[ch] === undefined) this.held[ch] = Math.round(inp[0] * levels) / levels;
      // The hold counter runs from the file's first sample, so a node built part-way in starts where it would be.
      if (this.holds[ch] === undefined) this.holds[ch] = this.start % step;
      for (let n = 0; n < inp.length; n++) {
        // Per channel: advancing one shared counter only on the last channel
        // left every earlier channel either unheld or frozen for a whole
        // 128-sample quantum, clicking once a block.
        if (this.holds[ch] === 0) this.held[ch] = Math.round(inp[n] * levels) / levels;
        out[n] = this.held[ch] * mix + inp[n] * (1 - mix);
        this.holds[ch] = (this.holds[ch] + 1) % step;
      }
    }
    return true;
  }
}
registerProcessor("hf-bitcrush", HfBitcrush);

/** Linear-interpolated read, \`delaySamples\` behind the write head. */
function readTap(ring, write, delaySamples) {
  const len = ring.length;
  const pos = (write - 1 - delaySamples + len) % len;
  const i0 = Math.floor(pos);
  const frac = pos - i0;
  const i1 = (i0 + 1) % len;
  return ring[i0] * (1 - frac) + ring[i1] * frac;
}

/** Equal-power-ish crossfade, zero at a tap's reset point, which hides the splice. */
function xfade(phase) {
  return Math.sin(Math.PI * phase);
}

/**
 * Dual-tap granular delay line: two read taps 180° apart in a 100 ms grain,
 * each sweeping at a speed relative to the write head that shifts pitch
 * without changing duration. One tap is always fading in as the other fades
 * out, which hides the splice each tap makes when it wraps.
 *
 * write/phase are block-level state, advanced once per SAMPLE across all
 * channels together (not once per channel). Advancing them inside the
 * per-channel loop would move the tap 2x/4x too fast on a stereo/quad input.
 */
class HfPitchshift extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.p = o.processorOptions || {};
    this.grain = Math.round(sampleRate * 0.1);
    this.buf = [];
    this.write = 0;
    // The taps sweep at a constant rate from the start of the file, so a node built
    // part-way in joins the sweep where it would already be.
    const ratio0 = Math.pow(2, Math.max(-12, Math.min(12, this.p.semitones ?? 0)) / 12);
    const turns = (this.p.__hfElapsed ?? 0) * sampleRate * ((1 - ratio0) / this.grain);
    this.phase = turns - Math.floor(turns);
    // Samples written so far, capped at one grain. The taps read up to a grain
    // behind the write head, so until this fills they would read the ring's
    // zeros, so the head of every clip came out attenuated or silent.
    this.filled = 0;
    // How much of the wet (pitch-shifted) path is currently in the output, and
    // where it is heading. Crossing between dry and wet is a ~50 ms jump in the
    // signal, so it is RAMPED rather than switched: a hard swap either way is a
    // click. Ramping in both directions is also what lets a node return to true
    // bypass at semitones 0. A one-way latch left preview stuck with the delay
    // that the render, building a fresh node from the attribute, does not have.
    this.wet = 0;
    this.wetTarget = 0;
    // ~15 ms one-pole, short enough to feel immediate on a slider drag and long
    // enough that the splice is inaudible.
    this.wetCoef = Math.exp(-1 / (sampleRate * 0.015));
    this.port.onmessage = (e) => {
      if (e.data && e.data.__hfDispose) { this.dead = true; return; }
      this.p = { ...this.p, ...e.data };
    };
  }
  process(inputs, outputs) {
    if (this.dead) return false;
    const i = inputs[0], o = outputs[0];
    if (!i || !i.length) return true;
    const p = this.p;
    const semitones = Math.max(-12, Math.min(12, p.semitones ?? 0));
    const mix = Math.max(0, Math.min(1, p.mix ?? 1));
    const grain = this.grain;
    const ringLen = grain * 2;
    const n = i[0] ? i[0].length : 0;
    for (let ch = 0; ch < i.length; ch++) {
      if (!this.buf[ch]) this.buf[ch] = new Float32Array(ringLen);
    }

    // Nothing to shift, or mixed fully out. The grain delay is ~grain/2
    // whatever the ratio, so at semitones=0 this degenerated into a pure 50 ms
    // delay of the signal, while the copy for that exact setting reads
    // "Unchanged pitch".
    this.wetTarget = semitones === 0 ? 0 : mix;

    // Fully dry AND settled: take the cheap transparent path. The ring keeps
    // filling, so a later shift does not start cold.
    if (this.wetTarget === 0 && this.wet < 1e-4) {
      this.wet = 0;
      let w = this.write;
      for (let s = 0; s < n; s++) {
        for (let ch = 0; ch < i.length; ch++) {
          const x = i[ch][s];
          this.buf[ch][w] = x;
          o[ch][s] = x;
        }
        w = (w + 1) % ringLen;
      }
      this.write = w;
      this.filled = Math.min(grain, this.filled + n);
      return true;
    }

    const ratio = Math.pow(2, semitones / 12);
    const inc = (1 - ratio) / grain;
    let write = this.write, phase = this.phase, filled = this.filled, wetNow = this.wet;
    const target = this.wetTarget, coef = this.wetCoef;
    for (let s = 0; s < n; s++) {
      phase += inc;
      phase -= Math.floor(phase);
      const phaseB = (phase + 0.5) % 1;
      const gA = xfade(phase), gB = xfade(phaseB);
      // Ramp the wet path in as the ring fills rather than reading zeros:
      // 100 ms of unshifted audio at the head of a clip beats 50 ms of silence.
      const warm = filled >= grain ? 1 : filled / grain;
      wetNow = target + coef * (wetNow - target);
      const wetMix = wetNow * warm;
      for (let ch = 0; ch < i.length; ch++) {
        const ring = this.buf[ch];
        const inp = i[ch], out = o[ch];
        const x = inp[s];
        ring[write] = x;
        const wet =
          readTap(ring, write, phase * grain) * gA + readTap(ring, write, phaseB * grain) * gB;
        out[s] = x * (1 - wetMix) + wet * wetMix;
      }
      write = (write + 1) % ringLen;
      if (filled < grain) filled++;
    }
    this.write = write;
    this.phase = phase;
    this.filled = filled;
    this.wet = wetNow;
    return true;
  }
}
registerProcessor("hf-pitchshift", HfPitchshift);
` + TRUE_PEAK_WORKLET_SOURCE;

// Registration is per context, not per module: a processor registered on one
// AudioContext does not exist on another, so caching a single promise made
// every context after the first believe it was ready when it was not.
const registered = new WeakMap<BaseAudioContext, Promise<void>>();

/** True once the processors are usable on this context. */
export function audioFxWorkletsReady(ctx: BaseAudioContext): boolean {
  return readyContexts.has(ctx);
}
const readyContexts = new WeakSet<BaseAudioContext>();

/**
 * Register the processors on a context. Idempotent per context, since
 * addModule throws if the same processor name is registered twice.
 */
export function ensureAudioFxWorklets(ctx: BaseAudioContext): Promise<void> {
  let modulePromise = registered.get(ctx);
  if (!modulePromise) {
    modulePromise = (async () => {
      if (!ctx.audioWorklet) {
        throw new Error(
          "AudioWorklet is unavailable: the page needs a secure context (https, localhost or file://)",
        );
      }
      // A data: URL rather than a blob:, because a blob inherits the page origin
      // and is treated as opaque on a file:// page, where the module then fails
      // to load with an unhelpful AbortError.
      const url = `data:text/javascript;base64,${btoa(
        String.fromCharCode(...new TextEncoder().encode(AUDIO_FX_WORKLET_SOURCE)),
      )}`;
      await ctx.audioWorklet.addModule(url);
      readyContexts.add(ctx);
    })().catch((err: unknown) => {
      // A failed registration must not be remembered. `readyContexts` is only
      // written on success, so callers correctly keep asking — and every ask
      // replayed this same rejected promise, leaving the limiter, compressor,
      // gate and bitcrush silent for the life of the context with no way back.
      // One transient failure (a slow module load, a context still warming up)
      // permanently disabled half the rack.
      registered.delete(ctx);
      throw err;
    });
    registered.set(ctx, modulePromise);
  }
  return modulePromise;
}
