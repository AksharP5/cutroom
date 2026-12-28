import { parentPort } from "node:worker_threads";
import { preparePreview } from "./previewCompiler";
import type { PreviewRequest } from "./previewCompiler";

parentPort!.on("message", async (request: PreviewRequest & { id: number }) => {
  const { id } = request;
  try {
    parentPort!.postMessage({ id, result: await preparePreview(request) });
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
