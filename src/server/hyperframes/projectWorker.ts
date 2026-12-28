import { Worker } from "node:worker_threads";
import type { MediaAnswer, MediaQuestion } from "./lintWorker";
import { mediaHeader } from "../media/header";

type Settle = { resolve(value: unknown): void; reject(error: Error): void };

/** Lint and preview have separate threads, and use the same request and shutdown protocol. */
export function createProjectWorker<Request extends object>(
  url: URL,
  name: string,
) {
  let worker: Worker | undefined;
  const pending = new Map<number, Settle>();
  let next = 0;
  let retiring = false;
  function release() {
    retiring = true;
    if (!worker || pending.size) return;
    const current = worker;
    worker = undefined;
    void current.terminate();
  }
  const fail = (error: Error) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
    worker = undefined;
  };
  const start = () => {
    const started = new Worker(url);
    started.unref();
    started.on(
      "message",
      (
        message:
          { id: number; result?: unknown; error?: string } | MediaQuestion,
      ) => {
        if ("media" in message) {
          const answer = (reply: MediaAnswer) => started.postMessage(reply);
          mediaHeader(message.media).then(
            (json) => answer({ media: message.media, json }),
            () => answer({ media: message.media }),
          );
          return;
        }
        const { id, result, error } = message;
        const request = pending.get(id);
        pending.delete(id);
        if (error === undefined) request?.resolve(result);
        else request?.reject(new Error(error));
        if (retiring) release();
      },
    );
    started.on("error", (error) => {
      if (worker === started) fail(error);
    });
    started.on("exit", () => {
      if (worker === started) fail(new Error(`${name} stopped unexpectedly.`));
    });
    return started;
  };
  const warm = () => {
    retiring = false;
    return (worker ??= start());
  };
  const run = (request: Request) =>
    new Promise<unknown>((resolve, reject) => {
      const id = next++;
      warm().postMessage({ ...request, id });
      pending.set(id, { resolve, reject });
    });
  return {
    warm,
    release,
    run,
    get started() {
      return !!worker && !retiring;
    },
    async close() {
      const stopping = worker;
      worker = undefined;
      fail(new Error("The editor is shutting down."));
      await stopping?.terminate();
    },
  };
}
