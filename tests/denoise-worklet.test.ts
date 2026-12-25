import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { windowPrerollSeconds } from "@hyperframes/engine";
import { ensureAudioFxWorklets } from "../vendor/hyperframes/packages/core/src/audio/audioFxWorklets";

type Processor = {
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const RATE = 48_000;
const LATENCY = 512;

// The worklet module exactly as a context receives it.
let source = "";
await ensureAudioFxWorklets({
  audioWorklet: {
    addModule: async (url: string) => {
      source = Buffer.from(url.split(",")[1]!, "base64").toString("utf8");
    },
  },
} as unknown as BaseAudioContext);

const denoise = (): Processor => {
  const processors = new Map<string, new (options: unknown) => Processor>();
  runInNewContext(source, {
    sampleRate: RATE,
    AudioWorkletProcessor: class {
      port = { onmessage: null, postMessage: () => {} };
    },
    registerProcessor: (
      name: string,
      processor: new (options: unknown) => Processor,
    ) => processors.set(name, processor),
  });
  const Denoise = processors.get("hf-denoise")!;
  return new Denoise({ processorOptions: { reduction: 12 } });
};

/** Runs whole quanta of `channels` planes through the processor and returns its output planes. */
const run = (processor: Processor, planes: Float32Array[]) => {
  const out = planes.map((plane) => new Float32Array(plane.length));
  for (let at = 0; at + 128 <= planes[0]!.length; at += 128) {
    const block = planes.map(() => new Float32Array(128));
    processor.process(
      [planes.map((plane) => plane.subarray(at, at + 128))],
      [block],
    );
    block.forEach((plane, channel) => out[channel]!.set(plane, at));
  }
  return out;
};

const energy = (plane: Float32Array, from: number, to: number) =>
  plane.subarray(from, to).reduce((sum, x) => sum + x * x, 0);

test("a track that opens on a word keeps that word at its level", () => {
  const word = Float32Array.from({ length: RATE }, (_, i) =>
    i < 0.4 * RATE
      ? 0.1 * Math.sin((2 * Math.PI * 220 * i) / RATE) +
        0.05 * Math.sin((2 * Math.PI * 440 * i) / RATE)
      : 0,
  );
  const [out] = run(denoise(), [word]);
  const end = 0.4 * RATE;
  const changeDb =
    10 *
    Math.log10(energy(out!, LATENCY, end + LATENCY) / energy(word, 0, end));
  expect(Math.abs(changeDb)).toBeLessThan(0.1);
});

test("a channel that drops out comes back silent instead of replaying what it held", () => {
  const processor = denoise();
  const tone = Float32Array.from(
    { length: RATE },
    (_, i) => 0.5 * Math.sin((2 * Math.PI * 1000 * i) / RATE),
  );
  run(processor, [new Float32Array(RATE), tone]);
  run(processor, [new Float32Array(RATE)]);
  const [, right] = run(processor, [
    new Float32Array(RATE / 10),
    new Float32Array(RATE / 10),
  ]);
  expect(Math.max(...right!.map(Math.abs))).toBe(0);
});

const hiss = () => {
  let seed = 1;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
};

test("a render that starts on a whole second matches one that starts at zero", () => {
  const noise = hiss();
  const speech = Float32Array.from({ length: 16 * RATE }, (_, i) => {
    const t = i / RATE;
    const word = t % 0.9 < 0.5 ? 0.05 * (1 + Math.sin(t * 1.7)) : 0;
    return 0.006 * noise() + word * Math.sin(2 * Math.PI * 180 * t);
  });
  const start = 7 * RATE;
  const [full] = run(denoise(), [speech]);
  const [late] = run(denoise(), [speech.subarray(start)]);
  const from = 13 * RATE;
  expect(late!.subarray(from - start)).toEqual(full!.subarray(from));
});

/** Room hiss that plays except between the two times, where the track has no clip. */
const gapped = (seconds: number, from: number, to: number) => {
  const noise = hiss();
  return Float32Array.from({ length: seconds * RATE }, (_, i) =>
    i >= from * RATE && i < to * RATE ? 0 : 0.02 * noise(),
  );
};

test.each([2, 20])(
  "a clip after a %i second gap starts as quiet as the last one ended",
  (gap) => {
    const [out] = run(denoise(), [gapped(gap + 6, 4, gap + 4)]);
    const level = (second: number, length: number) => {
      const from = second * RATE + LATENCY;
      return 10 * Math.log10(energy(out!, from, from + length * RATE) / length);
    };
    expect(Math.abs(level(gap + 4.1, 0.6) - level(3, 1))).toBeLessThan(1);
  },
);

test("a range that starts in a gap matches the whole render", () => {
  const track = gapped(77, 16, 74);
  const range = 75;
  const { seconds } = windowPrerollSeconds(
    { version: 1, nodes: [{ id: "n1", type: "denoise" }] },
    10,
    300,
  );
  const start = range - seconds;
  const [full] = run(denoise(), [track]);
  const [late] = run(denoise(), [track.subarray(start * RATE)]);
  expect(late!.subarray((range - start) * RATE)).toEqual(
    full!.subarray(range * RATE),
  );
}, 20_000);
