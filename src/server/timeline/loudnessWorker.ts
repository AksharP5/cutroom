import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { setPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { mkdirWithinProjectAsync } from "@hyperframes/core/safe-path";
import { z } from "zod";
import { parseAudioFxChain } from "@hyperframes/core/audio-fx";
import type { AudioElement } from "@hyperframes/engine";
import {
  RANDOM_NAME,
  ownerMark,
  sweepUnfinished,
  unfinishedName,
} from "../unfinished.ts";
import {
  chromiumSocketPathFits,
  createOwnedDirectory,
} from "../hyperframes/ownedDirectories.ts";
import { registerRenderIsolation } from "../hyperframes/renderIsolation.ts";
import {
  mountRenderSources,
  projectFolderPath,
  renderProjectFolder,
} from "../hyperframes/renderPaths.ts";
import { workerAbort } from "../workerAbort.ts";
import { mediaFingerprint } from "../media/cacheKeys.ts";
import { withoutSourceTags } from "../media/input.ts";
import {
  AUDIO_SAMPLE_RATE,
  audioFrameSample,
  sampleGridAudio,
} from "../hyperframes/audioClock.ts";
import { FpsSchema } from "../../shared/timeline/schema.ts";
import {
  ExportLoudnessSchema,
  ExportRangeSchema,
} from "../../shared/export.ts";
import {
  loudnessStems,
  mixedBusMessage,
  type LoudnessReport,
  type LoudnessStem,
} from "../../shared/timeline/loudness.ts";

/** Changes whenever the way a mix is rendered or measured changes. */
const VERSION = 7;
/** Rendered groups and prepared clips a project keeps, about eight 22-minute tracks. */
const MAX_SOUND_BYTES = 4 * 1024 ** 3;
/** Reports and stem levels; a scan writes up to four. */
const MAX_REPORTS = 400;
/** The true-peak meter's parts, and the fade in seconds that hides each part's cut from its
 * oversampling. Every sample is at full level in one part. */
const PEAK_PARTS = 4;
const PEAK_EDGE = 0.1;
/** ebur128's short-term window, in seconds. */
const STRETCH = 3;

const Input = z.object({
  projectDir: z.string(),
  /** The composition's path in the project. */
  entryFile: z.string(),
  sources: z.record(z.string(), z.string()),
  cacheDir: z.string(),
  fps: FpsSchema,
  durationFrames: z.int().nonnegative(),
  wav: z
    .object({
      outputPath: z.string(),
      stems: z.array(
        z.object({ role: z.enum(loudnessStems), path: z.string() }),
      ),
      range: ExportRangeSchema.nullable(),
      loudness: ExportLoudnessSchema.optional(),
      variables: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  clips: z.record(
    z.string(),
    z.object({ stem: z.enum(loudnessStems), track: z.int() }),
  ),
});
const Level = z.object({
  lufs: z.number().nullable(),
  peak: z.number().nullable(),
});
export type MixInput = z.infer<typeof Input>;

const abort = workerAbort();
const send = (event: unknown) =>
  process.stdout.write(`CUTROOM_LOUDNESS:${JSON.stringify(event)}\n`);
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

let work: string | undefined;
let temporary: string | undefined;
async function scan() {
  process.stdin.setEncoding("utf8");
  let body = "";
  for await (const chunk of process.stdin)
    body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const input = Input.parse(JSON.parse(body));
  const { wav } = input;
  // Measuring the mix runs while someone edits and plays: it gives way to the editor and the preview.
  if (!wav) setPriority(19);
  const progress = (stage: string, progress: number) => {
    if (wav) send({ type: "progress", stage, progress });
  };
  // Audio effects run in a browser. Its temporary files are kept in a folder named for this
  // worker, so the next one can clear them if this one is killed.
  temporary = await createOwnedDirectory(tmpdir(), "cutroom-loudness");
  const projectDir = await renderProjectFolder(input.projectDir, temporary);
  mountRenderSources(input.sources, input.projectDir, projectDir);
  input.cacheDir = projectFolderPath(
    input.cacheDir,
    input.projectDir,
    projectDir,
  );
  input.projectDir = projectDir;
  registerRenderIsolation({ dir: input.projectDir, sources: input.sources });
  // They import the engine, so they load only once the isolation hooks are registered.
  const { compileForRender } = await import("@hyperframes/producer");
  const {
    acquireBrowser,
    applyAudioFxChain,
    buildChromeArgs,
    getFfmpegBinary,
    processCompositionAudio,
    resolveProjectRelativeSrc,
  } = await import("@hyperframes/engine");

  // Compiled as an export compiles it, so mounted compositions and their assets are heard.
  await mkdirWithinProjectAsync(input.projectDir, input.cacheDir);
  const dir = await mkdtemp(join(input.cacheDir, `.work-${ownerMark()}-`));
  work = dir;
  if (chromiumSocketPathFits(temporary))
    for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = temporary;
  const downloads = join(dir, "downloads");
  const compiled = await compileForRender(
    input.projectDir,
    join(input.projectDir, input.entryFile),
    downloads,
    {
      entryFile: input.entryFile,
      variables: wav?.variables,
      abortSignal: abort.signal,
    },
  );
  const audios = sampleGridAudio(
    compiled.audios,
    compiled.html,
    compiled.subCompositions,
  );
  const master = compiled.masterFxChain;
  const duration = audioFrameSample(input.durationFrames, input.fps);

  // Each bus renders once, before its fader, so moving a fader re-renders nothing. Sound
  // outside a bus renders with the rest of its stem.
  const units = new Map<
    string,
    {
      elements: AudioElement[];
      weight: number;
      votes: Record<LoudnessStem, number>;
      tracks: Set<number>;
    }
  >();
  for (const audio of audios) {
    const clip =
      input.clips[
        audio.type === "video" ? audio.id.replace(/-audio$/, "") : audio.id
      ];
    const stem = clip?.stem ?? "effects";
    const id = audio.groupId ? `group:${audio.groupId}` : `stem:${stem}`;
    const unit = units.get(id) ?? {
      elements: [],
      weight: audio.groupAutomation ? 1 : (audio.groupVolume ?? 1),
      votes: { dialogue: 0, music: 0, effects: 0 },
      tracks: new Set<number>(),
    };
    if (
      wav?.stems.length &&
      audio.groupId &&
      loudnessStems.some((role) => role !== stem && unit.votes[role] > 0)
    )
      throw new Error(mixedBusMessage(audio.groupId));
    units.set(id, unit);
    unit.elements.push(
      audio.groupAutomation ? audio : { ...audio, groupVolume: 1 },
    );
    unit.votes[stem] += audio.end - audio.start;
    if (clip) unit.tracks.add(clip.track);
  }
  const range = wav?.range;
  const first = range ? audioFrameSample(range.start, input.fps) : 0;
  const last = range ? audioFrameSample(range.end, input.fps) : duration;
  let samples = duration;
  let offset = 0;
  const unit = units.size === 1 ? units.values().next().value : undefined;
  if (
    range &&
    unit &&
    unit.elements.every((a) => a.src === unit.elements[0]!.src)
  ) {
    const { rangeMix } = await import("../hyperframes/rangeAudio.ts");
    const window = rangeMix({
      audios: unit.elements,
      masterFxChain: master,
      durationSamples: duration,
      startSample: first,
      endSample: last,
    });
    if (window.audios.length) {
      unit.elements = window.audios;
      samples = window.sampleCount;
      offset = window.startSample;
    }
  }
  const seconds = samples / AUDIO_SAMPLE_RATE;
  const files = new Map<string, Promise<unknown>>();
  const fileStamp = (src: string) => {
    const downloaded = compiled.externalAssets.get(src);
    const stamp =
      files.get(src) ??
      (downloaded
        ? // Each scan downloads web media again, so only its contents say whether it changed.
          readFile(downloaded).then((bytes) =>
            createHash("sha256").update(bytes).digest("hex"),
          )
        : stat(resolveProjectRelativeSrc(src, input.projectDir), {
            bigint: true,
          }).then(
            (info) => mediaFingerprint(src, info),
            () => null,
          ));
    files.set(src, stamp);
    return stamp;
  };
  const planned = await Promise.all(
    [...units.values()].map(async (unit) => ({
      ...unit,
      stem: loudnessStems.reduce((best, stem) =>
        unit.votes[stem] > unit.votes[best] ? stem : best,
      ),
      key: hash({
        version: VERSION,
        samples,
        elements: unit.elements,
        files: await Promise.all(
          unit.elements.map(({ src }) => fileStamp(src)),
        ),
      }),
    })),
  );
  const key = hash({
    version: VERSION,
    fps: input.fps,
    frames: input.durationFrames,
    master,
    units: planned
      .map(({ key, weight, stem, tracks }) => [key, weight, stem, [...tracks]])
      .sort(),
  });
  const reportPath = join(input.cacheDir, `${key}.json`);
  if (!wav) {
    const cached = await readFile(reportPath, "utf8").catch(() => undefined);
    send({ type: "key", key, report: cached && JSON.parse(cached) });
    if (cached) return;
  }

  const unitsDir = join(input.cacheDir, "units");
  const clipsDir = join(input.cacheDir, "clips");
  progress("Rendering tracks", 10);
  await mkdirWithinProjectAsync(input.projectDir, unitsDir);
  await mkdirWithinProjectAsync(input.projectDir, clipsDir);
  const signal = abort.signal;
  const unitPath = (key: string) => join(unitsDir, `${key}.wav`);
  const total = planned.reduce((n, unit) => n + unit.elements.length, 0);
  let prepared = 0;
  const advance = (count: number) => {
    const before = Math.floor((45 * prepared) / total);
    prepared += count;
    const after = Math.floor((45 * prepared) / total);
    if (after > before) progress("Rendering tracks", 10 + after);
  };
  // Each render is opened as it is chosen: another scan may clear it from the cache before the mix.
  const reads = await Promise.all(
    planned.map(async (unit, index) => {
      const cached = await open(unitPath(unit.key)).catch(() => null);
      if (cached) {
        advance(unit.elements.length);
        return cached;
      }
      const kept = join(dir, `unit-${index}.wav`);
      const lease =
        wav && unit.elements.filter((audio) => audio.fxChain).length > 1
          ? await acquireBrowser(
              buildChromeArgs(
                { width: 1280, height: 720, captureMode: "screenshot" },
                { browserGpuMode: "software" },
              ),
            )
          : undefined;
      const result = await processCompositionAudio(
        unit.elements,
        input.projectDir,
        join(dir, `unit-${index}`),
        join(dir, `unit-${index}.m4a`),
        seconds,
        signal,
        {
          keepEncoderInputAt: kept,
          skipEncode: true,
          keptClipPath: async (made) => {
            if (made.src.startsWith(dir)) return;
            const file = await fileStamp(made.src);
            const key = hash({ version: VERSION, file, made });
            const path = join(clipsDir, `${key}.wav`);
            const now = new Date();
            await utimes(path, now, now).catch(() => {});
            return path;
          },
          onProgress: (stage, done) => {
            if (stage === "prepare" && done) advance(1);
          },
        },
        downloads,
      ).finally(() => lease?.release());
      if (!result.success)
        throw new Error(result.error ?? "The mix could not be rendered.");
      const rendered = await open(kept);
      await rename(kept, unitPath(unit.key));
      return rendered;
    }),
  );
  signal.throwIfAborted();

  const run = promisify(execFile);
  /** FFmpeg's log, run in the work folder so file names in filters need no escaping. */
  const ffmpeg = async (args: string[]) =>
    (
      await run(getFfmpegBinary(), ["-hide_banner", "-nostats", ...args], {
        cwd: dir,
        signal,
        maxBuffer: 16 * 1024 ** 2,
      })
    ).stderr;
  /** The summary an `ebur128@name` meter printed. */
  const summary = (stderr: string, name: string) => {
    const from = stderr.indexOf(`[ebur128@${name} @`);
    const text = from < 0 ? "" : stderr.slice(from).split("\n[", 2)[0]!;
    const read = (pattern: RegExp) => {
      const value = Number(pattern.exec(text)?.[1]);
      return Number.isFinite(value) ? value : null;
    };
    return {
      lufs: read(/I:\s+(-?[\d.]+|-inf) LUFS/),
      range: read(/LRA:\s+(-?[\d.]+) LU/),
      peak: read(/Peak:\s+(-?[\d.]+|-inf) dBFS/),
    };
  };

  // Each stem is its buses' renders at their fader levels, and Main the stems' sum. Every
  // render has the same length and float WAV header, so the sums reuse the first one's.
  const heard = loudnessStems.filter((stem) =>
    planned.some((unit) => unit.stem === stem),
  );
  progress("Mixing stems", 60);
  const outputs = [...heard, "main"].map((name) => join(dir, `${name}.wav`));
  if (heard.length) {
    const writes = await Promise.all(outputs.map((path) => open(path, "w")));
    try {
      const header = Buffer.alloc(4096);
      await reads[0]!.read(header, 0, header.length, 0);
      const start = header.indexOf("data") + 8;
      const { size } = await reads[0]!.stat();
      await Promise.all(writes.map((file) => file.write(header, 0, start, 0)));
      const CHUNK = 1 << 24;
      const unitChunks = planned.map(() => new Float32Array(CHUNK / 4));
      const sums = outputs.map(() => new Float32Array(CHUNK / 4));
      for (let at = start; at < size; at += CHUNK) {
        const bytes = Math.min(CHUNK, size - at);
        const length = bytes / 4;
        await Promise.all(
          reads.map((file, n) =>
            file.read(new Uint8Array(unitChunks[n]!.buffer), 0, bytes, at),
          ),
        );
        const main = sums.at(-1)!.fill(0, 0, length);
        heard.forEach((stem, s) => {
          const sum = sums[s]!.fill(0, 0, length);
          planned.forEach((unit, n) => {
            if (unit.stem !== stem) return;
            const samples = unitChunks[n]!;
            for (let i = 0; i < length; i++)
              sum[i]! += unit.weight * samples[i]!;
          });
          for (let i = 0; i < length; i++) main[i]! += sum[i]!;
        });
        await Promise.all(
          writes.map((file, s) =>
            file.write(new Uint8Array(sums[s]!.buffer, 0, bytes), 0, bytes, at),
          ),
        );
      }
    } finally {
      await Promise.all([...reads, ...writes].map((file) => file.close()));
    }
  }

  progress("Applying Main", 75);
  const summed = outputs.at(-1)!;
  const mixed =
    heard.length && master
      ? (
          await applyAudioFxChain(
            summed,
            parseAudioFxChain(master),
            join(dir, "main-fx.wav"),
            { trackId: "master", signal },
          )
        ).path
      : summed;
  if (wav) {
    const start = first - offset;
    const end = last - offset;
    const write = (
      source: string | undefined,
      path: string,
      codec = "pcm_s24le",
    ) =>
      ffmpeg([
        ...(source
          ? ["-i", source]
          : ["-f", "lavfi", "-i", `anullsrc=r=${AUDIO_SAMPLE_RATE}:cl=stereo`]),
        "-af",
        `atrim=start_sample=${start}:end_sample=${end},asetpts=PTS-STARTPTS,apad=whole_len=${end - start}`,
        "-ar",
        String(AUDIO_SAMPLE_RATE),
        "-ac",
        "2",
        "-c:a",
        codec,
        ...withoutSourceTags,
        path,
      ]);
    progress("Writing WAV files", 85);
    const mix = async () => {
      const source = heard.length ? mixed : undefined;
      if (!wav.loudness || !source) {
        await write(source, wav.outputPath);
        return;
      }
      const path = join(dir, "range.wav");
      const limited = join(dir, "limited.wav");
      await write(source, path, "pcm_f32le");
      const meter = async (file: string) =>
        summary(
          await ffmpeg([
            "-i",
            file,
            "-af",
            "ebur128@main=peak=true:framelog=verbose",
            "-f",
            "null",
            "-",
          ]),
          "main",
        );
      const initial = await meter(path);
      if (
        initial.lufs === null ||
        initial.lufs <= -70 ||
        initial.peak === null
      ) {
        await write(source, wav.outputPath);
        return;
      }
      const ceiling = -1.5;
      let gainDb = wav.loudness - initial.lufs;
      const limit = () =>
        applyAudioFxChain(
          path,
          {
            version: 1,
            nodes: [{ type: "truepeak", id: "loudness", params: { ceiling } }],
          },
          limited,
          { trackId: "loudness", signal, inputGain: 10 ** (gainDb / 20) },
        );
      await limit();
      const first = await meter(limited);
      const shortfall = first.lufs === null ? 0 : wav.loudness - first.lufs;
      if (Math.abs(shortfall) >= 0.1) {
        gainDb += shortfall;
        await limit();
      }
      await ffmpeg([
        ...["-i", limited, "-c:a", "pcm_s24le"],
        ...withoutSourceTags,
        wav.outputPath,
      ]);
      const final = await meter(wav.outputPath);
      if (final.lufs === null || final.peak === null)
        throw new Error("Could not measure the WAV mix.");
      return {
        lufs: final.lufs,
        truePeak: final.peak,
        gainDb,
        limitedDb: Math.max(0, initial.peak + gainDb - ceiling),
      };
    };
    const [loudness] = await Promise.all([
      mix(),
      ...wav.stems.map(({ role, path }) =>
        write(outputs[heard.indexOf(role)], path),
      ),
    ]);
    await prune();
    send({ type: "exported", loudness });
    return;
  }

  /** Main after its effects, metered in one pass, with its true peak read in parts at once. */
  const measureMain = async () => {
    const parts = Array.from({ length: PEAK_PARTS }, async (_, k) => {
      const from = Math.max(0, (k * seconds) / PEAK_PARTS - PEAK_EDGE);
      const to = Math.min(
        seconds,
        ((k + 1) * seconds) / PEAK_PARTS + PEAK_EDGE,
      );
      const filters = [
        k > 0 && `afade=in:d=${PEAK_EDGE}`,
        k < PEAK_PARTS - 1 &&
          `afade=out:st=${to - from - PEAK_EDGE}:d=${PEAK_EDGE}`,
        "ebur128@main=peak=true:framelog=verbose",
      ].filter(Boolean);
      const log = await ffmpeg([
        "-ss",
        String(from),
        "-to",
        String(to),
        "-i",
        mixed,
        "-af",
        filters.join(","),
        "-f",
        "null",
        "-",
      ]);
      return summary(log, "main").peak;
    });
    const [log, ...peaks] = await Promise.all([
      ffmpeg([
        "-i",
        mixed,
        "-af",
        "ebur128@main=metadata=1:framelog=verbose,ametadata=mode=print:key=lavfi.r128.S:file=short-term.txt",
        "-f",
        "null",
        "-",
      ]),
      ...parts,
    ]);
    const heardPeaks = peaks.filter((peak) => peak !== null);
    const printed = await readFile(join(dir, "short-term.txt"), "utf8");
    const pattern = /pts_time:([\d.]+)\s+lavfi\.r128\.S=(-?[\d.]+)/g;
    return {
      ...summary(log, "main"),
      truePeak: heardPeaks.length ? Math.max(...heardPeaks) : null,
      // Each value is the 3 s ending with its 100 ms frame.
      shortTerm: [...printed.matchAll(pattern)]
        .map(([, time, lufs]) => ({
          end: Number(time) + 0.1,
          lufs: Number(lufs),
        }))
        .filter(({ end, lufs }) => end >= STRETCH - 1e-6 && lufs > -50),
    };
  };
  const silence: Awaited<ReturnType<typeof measureMain>> = {
    lufs: null,
    range: null,
    peak: null,
    truePeak: null,
    shortTerm: [],
  };
  /** A stem's level, read again only when its sound changed. */
  const measureStem = async (stem: LoudnessStem) => {
    const made = planned
      .filter((unit) => unit.stem === stem)
      .map(({ key, weight }) => [key, weight]);
    const path = join(input.cacheDir, `${hash(made)}.json`);
    const known = await readFile(path, "utf8").catch(() => undefined);
    if (known) {
      const now = new Date();
      await utimes(path, now, now).catch(() => {});
      return Level.parse(JSON.parse(known));
    }
    const log = await ffmpeg([
      "-i",
      outputs[heard.indexOf(stem)]!,
      "-af",
      `ebur128@${stem}=peak=sample:framelog=verbose`,
      "-f",
      "null",
      "-",
    ]);
    const { lufs, peak } = summary(log, stem);
    await writeFile(path, JSON.stringify({ lufs, peak }));
    return { lufs, peak };
  };
  const [levels, main] = await Promise.all([
    Promise.all(heard.map(measureStem)),
    heard.length ? measureMain() : silence,
  ]);
  const { shortTerm } = main;
  const stems = loudnessStems.map((stem) => {
    const { lufs, peak } = levels[heard.indexOf(stem)] ?? silence;
    const tracks = planned.flatMap((unit) =>
      unit.stem === stem ? [...unit.tracks] : [],
    );
    return { stem, lufs, peak, tracks: [...new Set(tracks)] };
  });
  const frame = (time: number) =>
    Math.min(
      input.durationFrames,
      Math.max(0, Math.round((time * input.fps.num) / input.fps.den)),
    );
  /** Up to three stretches, most extreme first, none overlapping another. */
  const pick = (order: 1 | -1) => {
    const taken: typeof shortTerm = [];
    for (const value of shortTerm.toSorted((a, b) => order * (b.lufs - a.lufs)))
      if (
        taken.length < 3 &&
        taken.every(({ end }) => Math.abs(end - value.end) >= STRETCH)
      )
        taken.push(value);
    return taken.map(({ end, lufs }) => ({
      start: frame(end - STRETCH),
      end: frame(end),
      lufs: Math.round(lufs * 10) / 10,
    }));
  };
  const report: LoudnessReport = {
    lufs: main.lufs,
    range: main.lufs === null ? null : main.range,
    truePeak: main.truePeak,
    loudest: pick(1),
    quietest: pick(-1),
    stems: Object.fromEntries(
      stems.map(({ stem, lufs, peak, tracks }) => [
        stem,
        { lufs, peak, tracks: tracks.toSorted((a, b) => a - b) },
      ]),
    ) as LoudnessReport["stems"],
  };
  await writeFile(reportPath, JSON.stringify(report));
  send({ type: "report", report });
  await prune();

  // Keep the newest reports and the most recently used renders.
  async function prune() {
    const now = new Date();
    await Promise.all(
      planned.map(({ key }) => utimes(unitPath(key), now, now).catch(() => {})),
    );
    const dated = async (dir: string, suffix: string) =>
      (
        await Promise.all(
          (await readdir(dir))
            .filter((name) => name.endsWith(suffix))
            .map(async (name) => {
              const path = join(dir, name);
              const { size, mtimeMs } = await stat(path);
              return { path, size, mtimeMs };
            }),
        )
      ).sort((a, b) => b.mtimeMs - a.mtimeMs);
    let kept = 0;
    const sounds = [
      ...(await dated(unitsDir, ".wav")),
      ...(await dated(clipsDir, ".wav")),
    ].sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const sound of sounds) {
      kept += sound.size;
      if (kept > MAX_SOUND_BYTES) await rm(sound.path, { force: true });
    }
    for (const old of (await dated(input.cacheDir, ".json")).slice(MAX_REPORTS))
      await rm(old.path, { force: true });
    // Work left by a scan that was killed outright.
    await sweepUnfinished(
      input.cacheDir,
      unfinishedName("\\.work-", RANDOM_NAME),
    );
  }
}

try {
  await scan();
} catch (error) {
  send({
    type: "error",
    cancelled: abort.signal.aborted,
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
} finally {
  for (const path of [work, temporary])
    if (path) await rm(path, { recursive: true, force: true });
}
