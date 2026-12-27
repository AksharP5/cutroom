import { parentPort } from "node:worker_threads";
import { analyzeMusicFromSignal } from "@hyperframes/core/beats";

parentPort?.once(
  "message",
  async ({
    samples,
    sampleRate,
  }: {
    samples: Float32Array;
    sampleRate: number;
  }) => {
    const { beatTimes, beatStrengths, bpm, bpmConfidence } =
      await analyzeMusicFromSignal({ sampleRate, channels: [samples] });
    parentPort!.postMessage({ beatTimes, beatStrengths, bpm, bpmConfidence });
  },
);
