import { parentPort, workerData } from "node:worker_threads";
import { hashFile } from "./blobStore";

if (!parentPort || typeof workerData !== "string")
  throw new Error("History needs a recording to read.");
parentPort.postMessage(await hashFile(workerData));
