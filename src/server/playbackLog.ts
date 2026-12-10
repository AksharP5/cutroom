import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { PlaybackSampleSchema } from "../shared/playbackLog";

const ROTATE_BYTES = 2 * 1024 * 1024;

/**
 * Appends the editor's playback samples to `<data dir>/logs/playback.jsonl`. Past 2 MB the file
 * becomes `playback.1.jsonl`, replacing the one before. Nothing leaves the computer.
 */
export function createPlaybackLogRoutes(
  dataDir: string,
  mediaWorkedWithin: (ms: number) => boolean,
) {
  const directory = join(dataDir, "logs");
  const file = join(directory, "playback.jsonl");
  let writing = Promise.resolve();
  const append = async (line: string) => {
    await mkdir(directory, { recursive: true });
    const size = await stat(file).then(
      ({ size }) => size,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      },
    );
    if (size + Buffer.byteLength(line) > ROTATE_BYTES)
      await rename(file, join(directory, "playback.1.jsonl"));
    await appendFile(file, line);
  };
  return new Hono().post("/playback-log", async (c) => {
    const sample = PlaybackSampleSchema.parse(await c.req.json());
    const line = `${JSON.stringify({
      at: new Date().toISOString(),
      ...sample,
      mediaJobs: mediaWorkedWithin(sample.ms),
    })}\n`;
    // One write at a time, so a rotation never races an append.
    const written = writing.then(() => append(line));
    writing = written.catch(() => {});
    await written;
    return c.body(null, 204);
  });
}
