import { HttpError } from "../../shared/errors";
import { mediaSettings } from "../../shared/media";
import type { Project } from "../../shared/project";
import type { MediaService } from "./service";

const { peakBucketSamples, peakSampleRate } = mediaSettings;
const fullScale = 32768;

/**
 * A source's sound level from its peaks file (CRPK, see `encodePeaks`), read from the finest
 * level: one min/max pair per `peakBucketSamples` samples, 2 ms at 48 kHz.
 */
export function readLevels(file: string) {
  // A peaks file is named by its source's content and never rewritten, so a read stays good.
  const cached = recent.get(file) ?? parse(file);
  recent.delete(file);
  recent.set(file, cached);
  if (recent.size > 4) recent.delete(recent.keys().next().value!);
  cached.catch(() => recent.delete(file));
  return cached;
}

async function parse(file: string) {
  const header = Buffer.from(await Bun.file(file).slice(0, 48).arrayBuffer());
  if (
    header.toString("latin1", 0, 4) !== "CRPK" ||
    header.readUInt32LE(4) !== 2
  )
    throw new Error(`${file} is not a Cutroom peaks file.`);
  const pairs = header.readUInt32LE(36);
  const offset = header.readUInt32LE(40);
  const samples = new Int16Array(
    await Bun.file(file)
      .slice(offset, offset + pairs * 4)
      .arrayBuffer(),
  );
  const bucket = (seconds: number) =>
    (seconds * peakSampleRate) / peakBucketSamples;
  return {
    duration: (pairs * peakBucketSamples) / peakSampleRate,
    /** The loudest sample between two source times, in dBFS; -90.3, one 16-bit step, for digital silence. */
    peak(from: number, to: number) {
      const first = Math.max(0, Math.floor(bucket(Math.min(from, to))));
      const last = Math.min(
        pairs,
        Math.max(first + 1, Math.ceil(bucket(Math.max(from, to)))),
      );
      let loudest = 1;
      for (let index = first * 2; index < last * 2; index++)
        loudest = Math.max(loudest, Math.abs(samples[index]!));
      return Math.round(200 * Math.log10(loudest / fullScale)) / 10;
    },
  };
}

export type Levels = Awaited<ReturnType<typeof parse>>;
const recent = new Map<string, Promise<Levels>>();

/** A file's levels, or why it has none yet. */
export type Sound = { levels: Levels } | { missing: string };

/** A project file's levels once its peaks are made. Asking starts them but never waits. */
export async function fileLevels(
  media: MediaService,
  project: Project,
  path: string,
): Promise<Sound> {
  try {
    const { artifact, state } = await media.request(project, path, "peaks");
    if (artifact) return { levels: await readLevels(artifact) };
    return {
      missing:
        state.status === "failed"
          ? `peaks failed: ${state.error}`
          : "peaks building",
    };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return { missing: error.message };
  }
}
