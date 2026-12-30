import { expect, test } from "bun:test";
import { renderAudioFxChainInProcess } from "@hyperframes/core/audio-fx-processors";

const RATE = 48_000;
const limit = async (samples: Float32Array) =>
  (
    await renderAudioFxChainInProcess([samples], RATE, {
      version: 1,
      nodes: [{ id: "n1", type: "limiter", params: { limit: -2 } }],
    })
  )[0]!;
const peakDb = (samples: Float32Array) =>
  20 * Math.log10(samples.reduce((peak, x) => Math.max(peak, Math.abs(x)), 0));
const tone = (seconds: number, level: number) =>
  Float32Array.from(
    { length: seconds * RATE },
    (_, i) => level * Math.sin((2 * Math.PI * 1000 * i) / RATE),
  );

test("a limiter holds a 1 ms click and a steady tone at its ceiling, and leaves quiet sound alone", async () => {
  const click = new Float32Array(RATE).fill(0);
  click.set(tone(0.001, 1), RATE / 2);
  expect(peakDb(await limit(click))).toBeCloseTo(-2, 3);

  const loud = await limit(tone(1, 1));
  expect(peakDb(loud)).toBeCloseTo(-2, 3);
  expect(peakDb(loud.subarray(RATE / 2))).toBeCloseTo(-2, 1);

  const quiet = tone(1, 0.5);
  expect(await limit(quiet)).toEqual(quiet);
});

test("true-peak limiting holds a peak that falls between quieter samples, right after silence", async () => {
  // Sampled an eighth of a cycle off its crest, this tone reaches 1.2 but no sample passes 0.85.
  const between = Float32Array.from({ length: RATE }, (_, i) =>
    i < RATE / 2 ? 0 : 1.2 * Math.sin((Math.PI / 2) * i + Math.PI / 4),
  );
  const [held] = await renderAudioFxChainInProcess([between], RATE, {
    version: 1,
    nodes: [{ id: "n1", type: "truepeak", params: { ceiling: -1 } }],
  });
  const settled = held!.subarray(RATE / 2 + 2400);
  expect(peakDb(settled) - 20 * Math.log10(Math.SQRT1_2)).toBeCloseTo(-1, 1);
});
