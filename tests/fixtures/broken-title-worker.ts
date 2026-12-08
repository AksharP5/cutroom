import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

// Runs the real render worker with its last title's transparent layer broken, and with the
// titles capturing beside the encode whatever memory is free, so that capture fails mid-export.
const input = JSON.parse(await text(process.stdin));
const layers = input.direct?.layers;
const title = layers && Object.keys(layers.documents).at(-1);
if (title === undefined)
  throw new Error("The export has no title layers to break.");
layers.documents[title] = "<!doctype html><html><body></body></html>";
layers.overlap = true;
const worker = spawn(
  process.execPath,
  [
    ...process.execArgv,
    fileURLToPath(
      new URL("../../src/server/hyperframes/renderWorker.ts", import.meta.url),
    ),
  ],
  { stdio: ["pipe", "inherit", "inherit"] },
);
worker.stdin.end(JSON.stringify(input));
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => worker.kill(signal));
worker.once("exit", (code) => process.exit(code ?? 1));
