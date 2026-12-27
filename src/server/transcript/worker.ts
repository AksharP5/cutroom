import { setPriority } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { TranscribeTaskSchema } from "../media/protocol";
import type { MediaEventSchema, TranscribeTask } from "../media/protocol";
import { missingWords } from "./gaps";
import { recognize, timedWords, type Recognizer } from "./recognize";

const send = (event: z.infer<typeof MediaEventSchema>) =>
  console.log(JSON.stringify(event));

export async function runTranscription(
  task: TranscribeTask,
  engine?: Recognizer,
) {
  const { source, directory, gaps, model, language } = task;
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort());
  const engineTask = { dir: directory, model, language };
  try {
    send({ type: "started" });
    if (gaps) setPriority(19);
    const words = gaps
      ? await missingWords(
          source,
          directory,
          gaps,
          controller.signal,
          (input, progress) =>
            recognize(
              { ...engineTask, input, timeoutMs: 12 * 60 * 60 * 1000 },
              controller,
              (through) =>
                send({ type: "progress", progress: progress(through) }),
              undefined,
              engine,
            ).then((result) => timedWords(result).words),
        )
      : await recognize(
          { ...engineTask, input: source },
          controller,
          (through) =>
            send({
              type: "progress",
              progress: through / Math.max(through + 5, 1),
            }),
          (message) => send({ type: "status", message }),
          engine,
        );
    await Bun.write(join(directory, "words.json"), JSON.stringify(words));
    send({ type: "done" });
  } catch (error) {
    send({
      type: "error",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

if (import.meta.main)
  await runTranscription(TranscribeTaskSchema.parse(await Bun.stdin.json()));
