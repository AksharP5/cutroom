import { resolve } from "node:path";

export const testRoot = resolve(
  process.env.CUTROOM_E2E_DIR ?? ".cutroom-dev/e2e",
);

/** The parallel slot this worker runs in. Each slot has its own server. */
export const slot = Number(process.env.TEST_PARALLEL_INDEX ?? 0);

/** Where a slot's server keeps its data and projects. */
export const serverRoot = (index = slot) => resolve(testRoot, String(index));
