import { expect, test } from "bun:test";
import {
  sceneQueues,
  shareBrowsers,
} from "../src/server/hyperframes/renderForeground";

const running = () => new AbortController().signal;

/** Draws scenes that take a millisecond per frame in one browser, and reports what each was given. */
async function drawn(frames: number[], browsers: number) {
  let inUse = 0;
  let most = 0;
  const given: Record<number, number> = {};
  await shareBrowsers(
    frames.map((frames) => ({ frames })),
    browsers,
    running(),
    async ({ frames }, share) => {
      given[frames] = share;
      inUse += share;
      most = Math.max(most, inUse);
      await Bun.sleep(frames / share);
      inUse -= share;
    },
  );
  return { given, most };
}

test("every scene starts at once when there is a browser for each, and a long one gets the spare", async () => {
  expect(await drawn([100, 110, 120], 4)).toEqual({
    given: { 120: 1, 110: 2, 100: 1 },
    most: 4,
  });
  expect((await drawn([300], 4)).given).toEqual({ 300: 4 });
});

test("a long scene among many short ones gets most of the browsers, within the budget", async () => {
  const { given, most } = await drawn([400, 50, 51, 52, 53, 54, 55], 4);
  expect(given[400]).toBe(2);
  expect(most).toBe(4);
});

test("a scene that fails stops the others, and the export hears of it once they have", async () => {
  const stopped: number[] = [];
  const failed = shareBrowsers(
    [{ frames: 3 }, { frames: 2 }, { frames: 1 }],
    2,
    running(),
    async ({ frames }, _, signal) => {
      if (frames === 2) throw new Error("The page crashed.");
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      await Bun.sleep(10);
      stopped.push(frames);
    },
  );
  await expect(failed).rejects.toThrow("The page crashed.");
  expect(stopped).toEqual([3]);
});

test("scenes split into even queues in timeline order, and a long scene leaves browsers to help it", () => {
  const queues = (frames: number[], browsers: number) =>
    sceneQueues(
      frames.map((frames) => ({ frames })),
      browsers,
    ).map(({ scenes }) => scenes.map(({ frames }) => frames));
  expect(queues([10, 40, 20, 30], 2)).toEqual([
    [10, 40],
    [20, 30],
  ]);
  expect(queues([50, 1000, 60, 40], 4)).toEqual([[1000], [50, 60, 40]]);
  expect(queues([], 4)).toEqual([]);
});
