import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

// Runs the real render worker with the titles capturing beside the encode, whatever memory is
// free, and every title's render stalled as a browser that hangs at startup.
const input = JSON.parse(await text(process.stdin));
if (!input.direct?.layers)
  throw new Error("The export has no title layers to stall.");
input.direct.layers.overlap = true;
const worker = spawn(
  process.execPath,
  [
    ...process.execArgv,
    "--import",
    new URL("./stall-title-render.ts", import.meta.url).href,
    fileURLToPath(
      new URL("../../src/server/hyperframes/renderWorker.ts", import.meta.url),
    ),
  ],
  {
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, CUTROOM_TEST_STALL: "worker" },
  },
);
worker.stdin.end(JSON.stringify(input));
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => worker.kill(signal));
worker.once("exit", (code) => process.exit(code ?? 1));
