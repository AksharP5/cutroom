import { join, dirname } from "node:path";
import { FillTaskSchema } from "../../src/server/media/protocol";
import { runFill } from "../../src/server/transcript/fillWorker";
import { WordSchema } from "../../src/shared/project";

const task = FillTaskSchema.parse(await Bun.stdin.json());
await runFill(task, async (options) => {
  const transcriptPath = join(task.directory, "transcript.json");
  const project = dirname(task.source);
  await Bun.write(join(project, "listening"), "ready");
  const result = join(project, "heard.json");
  while (!(await Bun.file(result).exists())) {
    options.signal?.throwIfAborted();
    await Bun.sleep(10);
  }
  const words = WordSchema.array().parse(await Bun.file(result).json());
  await Bun.write(transcriptPath, JSON.stringify(words));
  return {
    kind: "transcribed",
    engine: "whisper",
    model: "small.en",
    detectedLanguage: "en",
    wordCount: words.length,
    captionFiles: { filled: [], skipped: [] },
    durationSeconds: 4,
    speechOnsetSeconds: 0,
    transcriptPath,
  };
});
