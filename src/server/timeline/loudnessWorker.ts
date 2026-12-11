import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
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
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { parseAudioFxChain } from "@hyperframes/core/audio-fx";
import type { AudioElement } from "@hyperframes/engine";
import { registerRenderIsolation } from "../hyperframes/renderIsolation.ts";
import {
  AUDIO_SAMPLE_RATE,
  audioFrameSample,
  sampleGridAudio,
} from "../hyperframes/audioClock.ts";
import { FpsSchema } from "../../shared/timeline/schema.ts";
import {
  loudnessStems,
  type LoudnessReport,
  type LoudnessStem,
} from "../../shared/timeline/loudness.ts";

/** Changes whenever the way a mix is rendered or measured changes. */
const VERSION = 1;
/** Rendered group WAVs a project keeps, about eight 22-minute tracks. */
const MAX_UNIT_BYTES = 4 * 1024 ** 3;
const MAX_REPORTS = 100;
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
  clips: z.record(
    z.string(),
    z.object({ stem: z.enum(loudnessStems), track: z.int() }),
  ),
});

const abort = new AbortController();
process.once("SIGTERM", () => abort.abort());
process.once("SIGINT", () => abort.abort());
const send = (event: unknown) =>
  process.stdout.write(`CUTROOM_LOUDNESS:${JSON.stringify(event)}\n`);
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

let work: string | undefined;
async function scan() {
  process.stdin.setEncoding("utf8");
  let body = "";
  for await (const chunk of process.stdin)
    body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const input = Input.parse(JSON.parse(body));
  registerRenderIsolation(input.sources);
  // They import the engine, so they load only once the isolation hooks are registered.
  const { compileForRender } = await import("@hyperframes/producer");
  const {
    applyAudioFxChain,
    getFfmpegBinary,
    processCompositionAudio,
    resolveProjectRelativeSrc,
  } = await import("@hyperframes/engine");

  // Compiled as an export compiles it, so mounted compositions and their assets are heard.
  await mkdir(input.cacheDir, { recursive: true });
  const dir = await mkdtemp(join(input.cacheDir, ".work-"));
  work = dir;
  const compiled = await compileForRender(
    input.projectDir,
    join(input.projectDir, input.entryFile),
    join(dir, "downloads"),
    { entryFile: input.entryFile },
  );
  const audios = sampleGridAudio(
    compiled.audios,
    compiled.html,
    compiled.subCompositions,
  );
  const master = compiled.masterFxChain;
  const samples = audioFrameSample(input.durationFrames, input.fps);
  const seconds = samples / AUDIO_SAMPLE_RATE;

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
    units.set(id, unit);
    unit.elements.push(
      audio.groupAutomation ? audio : { ...audio, groupVolume: 1 },
    );
    unit.votes[stem] += audio.end - audio.start;
    if (clip) unit.tracks.add(clip.track);
  }
  const files = new Map<string, Promise<unknown>>();
  const fileStamp = (src: string) => {
    const stamp =
      files.get(src) ??
      stat(resolveProjectRelativeSrc(src, input.projectDir)).then(
        ({ size, mtimeMs }) => [size, mtimeMs],
        () => null,
      );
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
  const cached = await readFile(reportPath, "utf8").catch(() => undefined);
  send({ type: "key", key, report: cached && JSON.parse(cached) });
  if (cached) return;

  const unitsDir = join(input.cacheDir, "units");
  await mkdir(unitsDir, { recursive: true });
  const signal = abort.signal;
  const unitPath = (key: string) => join(unitsDir, `${key}.wav`);
  await Promise.all(
    planned.map(async (unit, index) => {
      if (await stat(unitPath(unit.key)).catch(() => null)) return;
      const kept = join(dir, `unit-${index}.wav`);
      const result = await processCompositionAudio(
        unit.elements,
        input.projectDir,
        join(dir, `unit-${index}`),
        join(dir, `unit-${index}.m4a`),
        seconds,
        signal,
        { keepEncoderInputAt: kept, skipEncode: true },
      );
      if (!result.success)
        throw new Error(result.error ?? "The mix could not be rendered.");
      await rename(kept, unitPath(unit.key));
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
  const outputs = [...heard, "main"].map((name) => join(dir, `${name}.wav`));
  if (heard.length) {
    const reads = await Promise.all(
      planned.map(({ key }) => open(unitPath(key))),
    );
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

  /** Main after its effects, metered in one pass, with its true peak read in parts at once. */
  const measureMain = async () => {
    const summed = outputs.at(-1)!;
    const mixed = master
      ? (
          await applyAudioFxChain(
            summed,
            parseAudioFxChain(master),
            join(dir, "main-fx.wav"),
            { trackId: "master", signal },
          )
        ).path
      : summed;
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
  const [stemLogs, main] = await Promise.all([
    Promise.all(
      heard.map((stem, s) =>
        ffmpeg([
          "-i",
          outputs[s]!,
          "-af",
          `ebur128@${stem}=peak=sample:framelog=verbose`,
          "-f",
          "null",
          "-",
        ]),
      ),
    ),
    heard.length ? measureMain() : silence,
  ]);
  const { shortTerm } = main;
  const stems = loudnessStems.map((stem) => {
    const { lufs, peak } = summary(stemLogs.join("\n"), stem);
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

  // Keep the newest reports and the most recently used renders.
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
  for (const unit of await dated(unitsDir, ".wav")) {
    kept += unit.size;
    if (kept > MAX_UNIT_BYTES) await rm(unit.path, { force: true });
  }
  for (const old of (await dated(input.cacheDir, ".json")).slice(MAX_REPORTS))
    await rm(old.path, { force: true });
  // Work left by a scan that was killed outright.
  for (const name of await readdir(input.cacheDir))
    if (name.startsWith(".work-") && join(input.cacheDir, name) !== dir) {
      const { mtimeMs } = await stat(join(input.cacheDir, name));
      if (Date.now() - mtimeMs > 24 * 3600_000)
        await rm(join(input.cacheDir, name), { recursive: true, force: true });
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
  if (work) await rm(work, { recursive: true, force: true });
}
