import type { TranscribeOptions, TranscribeResult } from "hyperframes/api";
import { WordSchema } from "../../shared/project";

export type Recognizer = (
  options: TranscribeOptions,
) => Promise<TranscribeResult>;

export async function recognize(
  options: Pick<
    TranscribeOptions,
    "input" | "dir" | "model" | "language" | "timeoutMs"
  >,
  controller: AbortController,
  onWords: (through: number) => void,
  onStatus?: (message: string) => void,
  engine?: Recognizer,
) {
  const transcribe = engine ?? (await import("hyperframes/api")).transcribe;
  controller.signal.throwIfAborted();
  const result = await transcribe({
    ...options,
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
  return WordSchema.array().parse(await Bun.file(result.transcriptPath).json());
}
