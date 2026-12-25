import { join, dirname } from "node:path";
import { TranscribeTaskSchema } from "../../src/server/media/protocol";
import { runTranscription } from "../../src/server/transcript/worker";
import { WordSchema } from "../../src/shared/project";

const task = TranscribeTaskSchema.parse(await Bun.stdin.json());
await runTranscription(task, async (options) => {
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
