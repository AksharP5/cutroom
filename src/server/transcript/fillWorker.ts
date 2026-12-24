import { setPriority } from "node:os";
import { join } from "node:path";
import { FillTaskSchema } from "../media/protocol";
import type { FillTask } from "../media/protocol";
import { missingWords } from "./gaps";
import { recognize, type Recognizer } from "./recognize";

export async function runFill(task: FillTask, engine?: Recognizer) {
  const { source, directory, gaps, model, language } = task;
  const controller = new AbortController();
  process.on("SIGTERM", () => controller.abort());
  try {
    setPriority(19);
    const added = await missingWords(
      source,
      directory,
      gaps,
      controller.signal,
      (input, progress) =>
        recognize(
          {
            input,
            dir: directory,
            model,
            language,
            timeoutMs: 12 * 60 * 60 * 1000,
          },
          controller,
          (through) =>
            console.log(
              JSON.stringify({ type: "progress", progress: progress(through) }),
            ),
          undefined,
          engine,
        ),
    );
    await Bun.write(join(directory, "added.json"), JSON.stringify(added));
    console.log(JSON.stringify({ type: "done" }));
  } catch (error) {
    console.log(
      JSON.stringify({
        type: "error",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

if (import.meta.main)
  await runFill(FillTaskSchema.parse(await Bun.stdin.json()));
