import { expect, test } from "bun:test";
import { sourceCache } from "../src/client/pipeline/sources";

test("an evicted take opening late does not make its replacement ready or lose its retry", async () => {
  const first = Promise.withResolvers<string>();
  const retry = Promise.withResolvers<string>();
  const path = "take.mkv";
  let opens = 0;
  const cache = sourceCache(() => {
    if (++opens === 1) return first.promise;
    if (opens === 2) return Promise.reject(new Error("preparing"));
    return retry.promise;
  });

  const evicted = cache.get(path);
  cache.remove(path);
  const replacement = cache.get(path);
  await expect(replacement).rejects.toThrow("preparing");
  first.resolve("old take");
  await evicted;
  expect(cache.isOpen(path)).toBe(false);
  expect(cache.get(path)).toBe(replacement);

  cache.forgetFailures();
  const current = cache.get(path);
  expect(cache.isOpen(path)).toBe(false);
  retry.resolve("current take");
  expect(await current).toBe("current take");
  expect(cache.isOpen(path)).toBe(true);
  cache.forgetFailures();
  expect(cache.get(path)).toBe(current);
});

test("a file that fails to open is not opened again until the next plan", async () => {
  const opens: string[] = [];
  const cache = sourceCache(async (path) => {
    opens.push(path);
    if (path === "broken.mp4") throw new Error("The file has no video track.");
    return path;
  });
  // Every frame asks again.
  for (let frame = 0; frame < 3; frame++) {
    await expect(cache.get("broken.mp4")).rejects.toThrow("no video track");
    expect(await cache.get("talk.mp4")).toBe("talk.mp4");
  }
  expect(opens).toEqual(["broken.mp4", "talk.mp4"]);
  cache.forgetFailures();
  await expect(cache.get("broken.mp4")).rejects.toThrow();
  expect(await cache.get("talk.mp4")).toBe("talk.mp4");
  expect(opens).toEqual(["broken.mp4", "talk.mp4", "broken.mp4"]);
});
