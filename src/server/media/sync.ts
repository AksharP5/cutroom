import { Hono } from "hono";
import { z } from "zod";
import { HttpError } from "../../shared/errors";
import { localMediaPath, mediaSettings } from "../../shared/media";
import type { Project } from "../../shared/project";
import { TimelineError } from "../../shared/timeline/errors";
import { syncCommands, syncFiles } from "../../shared/timeline/sync";
import type { ProjectStore } from "../projects/store";
import type { createTimelineRoutes } from "../timeline/routes";
import { secondsOf } from "../../shared/timeline/piece";
import { canonicalProjectPath, projectPath } from "../projects/path";
import { firstSoundTime } from "./pictureIndex";
import type { MediaService } from "./service";

/** Seconds per value of the finest peak level: 2 ms at 48 kHz. */
const fine = mediaSettings.peakBucketSamples / mediaSettings.peakSampleRate;
/** Fine values per coarse one: the search runs at 10 ms. */
const coarse = 5;
/** The fine search reaches 50 ms either side of the coarse match. */
const reach = Math.round(0.05 / fine);
/** A second match closer than half a second is the same match. */
const apart = Math.round(0.5 / (fine * coarse));
const floorDb = -60;

/**
 * A file's sound level in dB above -60 dBFS, one value per 2 ms from its first decoded sound, read
 * from its peaks file (CRPK, see `encodePeaks`), and that sound's media time in seconds. Levels in
 * dB match a voice recorded loud on one file and quiet on another.
 */
async function envelope(media: MediaService, project: Project, path: string) {
  let result = await media.request(project, path, "peaks");
  while (!result.artifact) {
    if (result.state.status === "failed")
      throw new HttpError(422, `${path} has no peaks: ${result.state.error}`);
    await Bun.sleep(100);
    result = await media.request(project, path, "peaks");
  }
  const file = Bun.file(result.artifact);
  const header = Buffer.from(await file.slice(0, 48).arrayBuffer());
  const pairs = header.readUInt32LE(36);
  const offset = header.readUInt32LE(40);
  const samples = new Int16Array(
    await file.slice(offset, offset + pairs * 4).arrayBuffer(),
  );
  const levels = new Float64Array(pairs);
  for (let index = 0; index < pairs; index++) {
    const peak = Math.max(
      Math.abs(samples[index * 2]!),
      Math.abs(samples[index * 2 + 1]!),
      1,
    );
    levels[index] = Math.max(0, 20 * Math.log10(peak / 32768) - floorDb);
  }
  const source = await projectPath(project, path);
  const ffprobe = Bun.which("ffprobe")!;
  const start = await firstSoundTime((args) =>
    Bun.$`${ffprobe} -v error ${args} ${source}`.text(),
  );
  return { levels, start: secondsOf(start) };
}

/** In-place radix-2 FFT; `inverse` leaves the result unscaled. */
function fft(re: Float64Array, im: Float64Array, inverse: boolean) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    for (let k = 0; k < size / 2; k++) {
      const wRe = Math.cos(angle * k);
      const wIm = Math.sin(angle * k);
      for (let a = k; a < n; a += size) {
        const b = a + size / 2;
        const tRe = re[b]! * wRe - im[b]! * wIm;
        const tIm = re[b]! * wIm + im[b]! * wRe;
        re[b] = re[a]! - tRe;
        im[b] = im[a]! - tIm;
        re[a] = re[a]! + tRe;
        im[a] = im[a]! + tIm;
      }
    }
  }
}

const sums = (values: Float64Array) => {
  const sum = new Float64Array(values.length + 1);
  const squares = new Float64Array(values.length + 1);
  for (let index = 0; index < values.length; index++) {
    sum[index + 1] = sum[index]! + values[index]!;
    squares[index + 1] = squares[index]! + values[index]! ** 2;
  }
  return { sum, squares };
};
type Sums = ReturnType<typeof sums>;

/** Where `b` overlaps `a` when `b` starts `lag` values after `a`: `a`'s indexes `[from, to)`. */
const overlap = (
  a: { length: number },
  b: { length: number },
  lag: number,
) => ({
  from: Math.max(0, lag),
  to: Math.min(a.length, b.length + lag),
});

/** Pearson correlation of `a` and `b` over `a`'s `[from, to)`, given the sum of their products there. */
function correlation(
  a: Sums,
  b: Sums,
  from: number,
  to: number,
  lag: number,
  product: number,
) {
  const n = to - from;
  const sa = a.sum[to]! - a.sum[from]!;
  const sb = b.sum[to - lag]! - b.sum[from - lag]!;
  const va = a.squares[to]! - a.squares[from]! - (sa * sa) / n;
  const vb = b.squares[to - lag]! - b.squares[from - lag]! - (sb * sb) / n;
  return va > 0 && vb > 0 ? (product - (sa * sb) / n) / Math.sqrt(va * vb) : 0;
}

/** The lag within 50 ms of `around` where `b` best matches `a` at 2 ms, over `a`'s `[from, to)`. */
function refine(
  a: Float64Array,
  b: Float64Array,
  around: number,
  window = { from: 0, to: a.length },
) {
  const as = sums(a);
  const bs = sums(b);
  let best = { lag: around, score: -Infinity };
  for (let lag = around - reach; lag <= around + reach; lag++) {
    const whole = overlap(a, b, lag);
    const from = Math.max(whole.from, window.from);
    const to = Math.min(whole.to, window.to);
    if (to - from < 2) continue;
    let product = 0;
    for (let index = from; index < to; index++)
      product += a[index]! * b[index - lag]!;
    const score = correlation(as, bs, from, to, lag, product);
    if (score > best.score) best = { lag, score };
  }
  return best.lag;
}

/**
 * How many seconds after `a` starts `b` starts, from their 2 ms sound levels: the normalised
 * cross-correlation of 10 ms levels over the whole overlap, refined at 2 ms within 50 ms. The match
 * must beat any other by 1.5 times, or the answer is null. The last 60 s of the overlap are matched
 * again, and how far that lands from the first match is the drift.
 */
export function matchSound(a: Float64Array, b: Float64Array) {
  const decimate = (values: Float64Array) =>
    Float64Array.from(
      { length: Math.ceil(values.length / coarse) },
      (_, index) =>
        Math.max(...values.subarray(index * coarse, (index + 1) * coarse)),
    );
  const ca = decimate(a);
  const cb = decimate(b);
  let size = 1;
  while (size < ca.length + cb.length) size <<= 1;
  const aRe = new Float64Array(size);
  const aIm = new Float64Array(size);
  const bRe = new Float64Array(size);
  const bIm = new Float64Array(size);
  aRe.set(ca);
  bRe.set(cb);
  fft(aRe, aIm, false);
  fft(bRe, bIm, false);
  // a times the conjugate of b: entry lag (mod size) is then the sum of a[i] * b[i - lag].
  for (let index = 0; index < size; index++) {
    const re = aRe[index]! * bRe[index]! + aIm[index]! * bIm[index]!;
    const im = aIm[index]! * bRe[index]! - aRe[index]! * bIm[index]!;
    aRe[index] = re;
    aIm[index] = im;
  }
  fft(aRe, aIm, true);
  const as = sums(ca);
  const bs = sums(cb);
  // A match over less than half the shorter file is too thin to trust.
  const least = Math.min(ca.length, cb.length) / 2;
  const scores: { lag: number; score: number }[] = [];
  for (let lag = 1 - cb.length; lag < ca.length; lag++) {
    const { from, to } = overlap(ca, cb, lag);
    if (to - from < least) continue;
    const product = aRe[(lag + size) % size]! / size;
    scores.push({ lag, score: correlation(as, bs, from, to, lag, product) });
  }
  const best = scores.reduce(
    (top, entry) => (entry.score > top.score ? entry : top),
    { lag: 0, score: -Infinity },
  );
  // A rival below 0.01 counts as 0.01, so a match with none still has a finite confidence.
  const next = scores.reduce(
    (top, { lag, score }) =>
      Math.abs(lag - best.lag) > apart ? Math.max(top, score) : top,
    0.01,
  );
  const confidence = best.score / next;
  if (confidence < 1.5) return null;
  const lag = refine(a, b, best.lag * coarse);
  const end = overlap(a, b, lag).to;
  const tail = refine(a, b, lag, {
    from: end - Math.round(60 / fine),
    to: end,
  });
  const seconds = (values: number) => Math.round(values * fine * 1e6) / 1e6;
  return {
    offset: seconds(lag),
    confidence: Math.round(confidence * 100) / 100,
    drift: seconds(tail - lag),
  };
}

export const SyncRequestSchema = z.object({
  clipIds: z
    .array(z.string().min(1))
    .min(2)
    .describe(
      "Clips of two or more files recorded together; their linked partners come too",
    ),
  cameraId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A clip of the camera file, which stays put. Omitted: the file whose role is camera, else the one on the upper picture track",
    ),
});

const fileName = (src: string) => src.split("/").at(-1)!;

/**
 * Syncs files by sound: measures where each file starts against the camera, then answers the
 * edit that lines them up as ordinary commands, so the editor and agents apply it as one undo step.
 */
export function createSyncRoutes(
  store: ProjectStore,
  media: MediaService,
  timelineSnapshot: ReturnType<typeof createTimelineRoutes>["timelineSnapshot"],
) {
  return new Hono().post("/projects/:id/audio/sync", async (c) => {
    const project = await store.get(c.req.param("id"));
    const composition = canonicalProjectPath(
      c.req.query("composition") ?? "index.html",
    );
    const input = SyncRequestSchema.parse(await c.req.json());
    const snapshot = await timelineSnapshot(project, composition);
    if ("error" in snapshot) return c.json({ error: snapshot.error }, 422);
    const { timeline } = snapshot;
    let files: ReturnType<typeof syncFiles>;
    try {
      files = syncFiles(timeline, input.clipIds, input.cameraId);
    } catch (error) {
      if (!(error instanceof TimelineError)) throw error;
      return c.json({ error: error.message, code: error.code }, 422);
    }
    const path = (src: string) => {
      const local = localMediaPath(composition, src);
      if (!local)
        throw new HttpError(422, `${fileName(src)} is not a project file.`);
      return local;
    };
    const synced = await Promise.all(
      files.others.map(async ({ src }) => {
        const match = await soundOffset(
          media,
          project,
          path(files.camera.src),
          path(src),
        );
        const rate = timeline.fps.num / timeline.fps.den;
        return {
          src,
          ...match,
          frames: Math.round(match.offset * rate * 1000) / 1000,
        };
      }),
    );
    return c.json({
      label: "Sync by sound",
      revision: snapshot.revision,
      commands: syncCommands(
        timeline,
        files,
        synced.map(({ offset }) => offset),
      ),
      camera: files.camera.src,
      synced,
      notice: `Synced. ${synced
        .map(({ src, offset }) => {
          const [earlier, later] =
            offset < 0 ? [src, files.camera.src] : [files.camera.src, src];
          return `${fileName(later)} starts ${Math.abs(offset).toFixed(2)} s after ${fileName(earlier)}.`;
        })
        .join(" ")}`,
    });
  });
}

/** How many seconds after `reference` starts `other` starts, measured from their sound. */
export async function soundOffset(
  media: MediaService,
  project: Project,
  reference: string,
  other: string,
) {
  const [a, b] = await Promise.all([
    envelope(media, project, reference),
    envelope(media, project, other),
  ]);
  const match = matchSound(a.levels, b.levels);
  if (!match)
    throw new HttpError(
      422,
      `Could not match the sound of ${reference} and ${other}.`,
    );
  // The levels start at each file's first sound, which can sit after its media clock's zero.
  const offset = match.offset + a.start - b.start;
  return { ...match, offset: Math.round(offset * 1e6) / 1e6 };
}
