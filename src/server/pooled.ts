import { availableParallelism } from "node:os";

/** FFmpeg reads at once: one a core, at most 16, so a long selection queues instead of swamping. */
const READERS = Math.min(16, availableParallelism());

/** `work` on each item, `READERS` at a time, in order. The first failure starts no more. */
export async function pooled<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
) {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(READERS, items.length) }, async () => {
      while (next < items.length && !failed) {
        const index = next++;
        results[index] = await work(items[index]!).catch((error: unknown) => {
          failed = true;
          throw error;
        });
      }
    }),
  );
  return results;
}
