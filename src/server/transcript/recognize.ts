import type { TranscribeOptions, TranscribeResult } from "hyperframes/api";
import { z } from "zod";
import { speechInput } from "./audio";
import { WordSchema } from "../../shared/project";

// Whisper can give whole runs of words the same start and end. Only the
// recognizer may return these. Imports and saved scripts still require a span.
const HeardWords = z.array(z.object({ ...WordSchema.shape, end: z.number() }));

export function timedWords(result: unknown) {
  const heard = HeardWords.safeParse(result);
  if (!heard.success)
    throw new Error(
      "Whisper returned unreadable words. Import a transcript or try another model.",
    );
  const words = heard.data.filter(({ start, end }) => end > start);
  const skipped = heard.data.length - words.length;
  const first = skipped
    ? heard.data.find(({ start, end }) => end <= start)?.start
    : undefined;
  return { words, skipped, first };
}

export type Recognizer = (
  options: TranscribeOptions,
) => Promise<TranscribeResult>;

export async function recognize(
  options: Pick<
    TranscribeOptions,
    "input" | "model" | "language" | "timeoutMs"
  > & { dir: string },
  controller: AbortController,
  onWords: (through: number) => void,
  onStatus?: (message: string) => void,
  engine?: Recognizer,
): Promise<unknown> {
  const transcribe = engine ?? (await import("hyperframes/api")).transcribe;
  controller.signal.throwIfAborted();
  const result = await transcribe({
    ...options,
    input: await speechInput(options.input, options.dir, controller.signal),
    engine: "whisper",
    installRuntime: false,
    signal: controller.signal,
    onStatus: (message) => {
      if (/downloading/i.test(message))
        throw new Error(
          "The installed model changed while transcription was starting.",
        );
      onStatus?.(message);
    },
    onProgress: (event) => {
      if (event.type === "progress" && event.phase === "download")
        controller.abort(
          new Error(
            "The installed model changed while transcription was starting.",
          ),
        );
      if (event.type === "words") onWords(event.through);
    },
  });
  controller.signal.throwIfAborted();
  if (result.kind !== "transcribed")
    throw new Error("The transcription engine returned no transcript.");
  return Bun.file(result.transcriptPath).json();
}
