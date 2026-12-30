import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseAudioElements,
  processCompositionAudio,
} from "@hyperframes/engine";
import type { AudioElement } from "@hyperframes/engine";
import {
  alignRangeAudio,
  rangeMix,
} from "../src/server/hyperframes/rangeAudio";
import type { Fps } from "../src/shared/timeline/schema";

const ntsc = { num: 30000, den: 1001 };
const sample = (frame: number, fps: Fps = ntsc) =>
  Math.round((frame * fps.den * 48000) / fps.num);
const seconds = (frame: number, fps: Fps = ntsc) =>
  Number(((frame * fps.den) / fps.num).toFixed(6));

// A 20 second timeline shaped like a Cutroom edit. The A-roll cut (frame 315)
// and the loop (frame 285) start half a millisecond off the mixer's
// millisecond grid at 29.97. Moved 2 s earlier, the loop's start rounds to the
// other millisecond.
const composition = `<main data-composition-id="main" data-duration="20" data-fps="30000/1001">
<hf-audio-group id="track-2" data-cutroom-track="2" data-volume="0.5"></hf-audio-group>
<video id="a1" class="clip" src="aroll.mp4" data-has-audio="true" data-start="${seconds(225)}" data-duration="${seconds(90)}" data-media-start="0.3" data-fade-out="0.4"></video>
<video id="a2" class="clip" src="aroll.mp4" data-has-audio="true" data-start="${seconds(315)}" data-duration="${seconds(85)}" data-media-start="${(0.3 + seconds(90)).toFixed(6)}"></video>
<audio id="far" src="music.m4a" data-start="1" data-duration="2"></audio>
<audio id="bed" src="music.m4a" data-start="2" data-duration="12" data-media-start="1.25" data-audio-group="track-2" data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":0.2},{"t":8.4,"v":1,"curve":1},{"t":12,"v":0.4}]}]}'></audio>
<audio id="fast" src="music.m4a" data-start="${seconds(330)}" data-duration="3" data-media-start="0.5" data-playback-rate="1.5" data-fade-in="0.25"></audio>
<audio id="blip" src="blip.wav" data-start="${seconds(285)}" data-duration="2" loop data-audio-group="track-2"></audio>
<audio id="late" src="music.m4a" data-start="17" data-duration="2"></audio>
</main>`;

function elements(): AudioElement[] {
  return parseAudioElements(composition).map((audio) =>
    // Browser discovery attaches GSAP volume tweens in composition time.
    audio.id === "blip"
      ? {
          ...audio,
          volumeKeyframes: [
            { time: 10.2, volume: 1 },
            { time: 11, volume: 0.2 },
          ],
        }
      : audio,
  );
}

const highpass =
  '{"version":1,"nodes":[{"type":"highpass","id":"n1","params":{"frequency":400}}]}';
const compressor =
  '{"version":1,"nodes":[{"type":"compressor","id":"n1","params":{"threshold":-30,"ratio":6}}]}';

/** The same edit with Main and bus effects, placed on the sample grid as Cutroom places it. */
function effected(): AudioElement[] {
  return elements().map((audio) => ({
    ...audio,
    ...(audio.groupId && { groupFxChain: highpass }),
    samples: {
      start: Math.round(audio.start * 48000),
      end: Math.round(audio.end * 48000),
    },
  }));
}

async function ffmpeg(args: string[]) {
  const child = Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", ...args], {
    stderr: "pipe",
  });
  const [error, code] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
}

/** The float sum the mixer encodes, interleaved stereo at 48 kHz. */
async function mixed(
  dir: string,
  name: string,
  audios: AudioElement[],
  duration: number,
  masterFxChain?: string,
) {
  const pcm = join(dir, `${name}.wav`);
  const result = await processCompositionAudio(
    audios,
    dir,
    join(dir, `${name}-work`),
    join(dir, `${name}.m4a`),
    duration,
    undefined,
    { keepEncoderInputAt: pcm, masterFxChain },
  );
  expect(result.error).toBeUndefined();
  expect(result.success).toBe(true);
  const bytes = await readFile(pcm);
  const data = bytes.indexOf("data", 12);
  const size = bytes.readUInt32LE(data + 4);
  return new Float32Array(
    bytes.buffer.slice(
      bytes.byteOffset + data + 8,
      bytes.byteOffset + data + 8 + size,
    ),
  );
}

test("a range's mix covers only what is heard there, whole seconds earlier", () => {
  const mix = rangeMix({
    audios: elements(),
    durationSamples: 960_000,
    startSample: sample(300),
    endSample: sample(360),
  });
  expect(mix.audios.map((audio) => audio.id)).toEqual([
    "bed",
    "fast",
    "blip",
    "a1-audio",
    "a2-audio",
  ]);
  expect(mix.startSample).toBe(48_000);
  expect(mix.sampleCount).toBe(sample(360));

  const quiet = rangeMix({
    audios: elements(),
    durationSamples: 960_000,
    startSample: 729_600,
    endSample: 763_200,
  });
  expect(quiet.audios).toEqual([]);
  expect(quiet.startSample).toBe(672_000);
});

test("group automation reads the whole timeline, so it mixes in full", () => {
  const grouped = elements().map((audio) =>
    audio.groupId ? { ...audio, groupAutomation: '{"version":1}' } : audio,
  );
  expect(
    rangeMix({
      audios: grouped,
      durationSamples: 960_000,
      startSample: 480_000,
      endSample: 576_000,
    }),
  ).toEqual({ startSample: 0, sampleCount: 960_000, audios: grouped });
});

test("a bus feeding Main warms up for both effects in turn", () => {
  const mix = rangeMix({
    audios: effected(),
    masterFxChain: compressor,
    durationSamples: 960_000,
    startSample: 720_000,
    endSample: 960_000,
  });
  expect(mix.startSample).toBe(0);
});

test("bus modulation runs on the composition's clock, so it mixes in full", () => {
  const audios = effected();
  expect(
    rangeMix({
      audios,
      masterFxChain:
        '{"version":1,"nodes":[{"type":"chorus","id":"n1","params":{}}]}',
      durationSamples: 960_000,
      startSample: 480_000,
      endSample: 576_000,
    }),
  ).toEqual({ startSample: 0, sampleCount: 960_000, audios });
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "the marked MP4 keeps the final sample when the absolute edges round apart",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "range-audio-end-"));
    try {
      const videoPath = join(dir, "video.mp4");
      const audioPath = join(dir, "mix.wav");
      const outputPath = join(dir, "marked.mp4");
      await ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "color=s=64x48:r=30000/1001",
        "-frames:v",
        "2",
        videoPath,
      ]);
      await ffmpeg(["-f", "lavfi", "-i", "sine=r=48000:d=1", audioPath]);
      await alignRangeAudio({
        videoPath,
        audioPath,
        outputPath,
        fps: ntsc,
        frames: { start: 4, end: 6 },
        signal: new AbortController().signal,
      });
      const { stdout, stderr, exitCode } = Bun.spawnSync([
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=duration_ts,time_base",
        "-of",
        "csv=p=0",
        outputPath,
      ]);
      if (exitCode !== 0) throw new Error(stderr.toString());
      // Frame 4 is 6406.4 samples and frame 6 is 9609.6. The marked mix
      // owns [6406, 9610), even though two frames from zero occupy 3203 samples.
      expect(stdout.toString().trim()).toBe("1/48000,3204");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a large MP4 joined from parts keeps every picture and sample, with its index first",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "range-audio-parts-"));
    try {
      const audioPath = join(dir, "mix.wav");
      const outputPath = join(dir, "joined.mp4");
      const parts = [0, 1].map((part) => join(dir, `part ${part}.mp4`));
      for (const [seed, part] of parts.entries())
        await ffmpeg([
          ...["-f", "lavfi", "-i", "color=gray:s=640x360:r=30,format=yuv420p"],
          ...["-vf", `noise=alls=100:allf=t:all_seed=${seed + 1}`],
          ...["-frames:v", "30", "-c:v", "libx264", "-preset", "ultrafast"],
          ...["-qp", "1", "-video_track_timescale", "90000", part],
        ]);
      await ffmpeg(["-f", "lavfi", "-i", "sine=r=48000:d=2", audioPath]);
      await alignRangeAudio({
        videoPath: parts,
        audioPath,
        outputPath,
        fps: { num: 30, den: 1 },
        frames: { start: 0, end: 60 },
      });
      const probed = Bun.spawnSync([
        ...["ffprobe", "-v", "error", "-count_packets"],
        ...["-show_entries", "stream=nb_read_packets,duration_ts"],
        ...["-of", "csv=p=0", outputPath],
      ]);
      expect(probed.stdout.toString().trim().split("\n")).toEqual([
        "180000,60",
        expect.stringMatching(/^96000,/),
      ]);
      const boxes = [];
      const bytes = Buffer.from(await Bun.file(outputPath).arrayBuffer());
      for (let at = 0; at < bytes.length; at += bytes.readUInt32BE(at))
        boxes.push(bytes.toString("latin1", at + 4, at + 8));
      expect(boxes.filter((box) => box !== "free")).toEqual([
        "ftyp",
        "moov",
        "mdat",
      ]);
      expect(boxes).toContain("free");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(!Bun.which("ffmpeg"))(
  "a range mixes the same samples as the full mix, across offsets, cuts, rate, fades, gain, groups, loops and effects",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "range-audio-"));
    try {
      await ffmpeg([
        ...["-f", "lavfi", "-i", "testsrc2=size=64x48:rate=30:duration=8"],
        ...[
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.3*sin(2*PI*(220*t+40*t*t))|0.25*sin(2*PI*(310*t+25*t*t)):s=48000:d=8",
        ],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"],
        ...["-shortest", join(dir, "aroll.mp4")],
      ]);
      await ffmpeg([
        ...[
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.3*sin(2*PI*330*t)*(1+0.5*sin(2*PI*0.7*t))|0.3*sin(2*PI*495*t+1):s=44100:d=16",
        ],
        ...["-c:a", "aac", join(dir, "music.m4a")],
      ]);
      await ffmpeg([
        ...[
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.4*sin(2*PI*880*t)*exp(-3*t):s=48000:d=0.7",
        ],
        join(dir, "blip.wav"),
      ]);
      const plain = await mixed(dir, "full", elements(), 20);
      const withEffects = await mixed(
        dir,
        "full-fx",
        effected(),
        20,
        compressor,
      );
      for (const [fps, start, end, fx] of [
        [ntsc, 300, 360, false],
        [{ num: 30, den: 1 }, 300, 360, false],
        [ntsc, 0, 45, false],
        [ntsc, 560, 599, false],
        [ntsc, 300, 360, true],
        [ntsc, 560, 599, true],
      ] as const) {
        const { num } = fps;
        const full = fx ? withEffects : plain;
        const masterFxChain = fx ? compressor : undefined;
        const mix = rangeMix({
          audios: fx ? effected() : elements(),
          masterFxChain,
          durationSamples: 960_000,
          startSample: sample(start, fps),
          endSample: sample(end, fps),
        });
        const window = await mixed(
          dir,
          `range-${num}-${start}-${fx}`,
          mix.audios,
          mix.sampleCount / 48000,
          masterFxChain,
        );
        const from = sample(start, fps) * 2;
        const to = sample(end, fps) * 2;
        const offset = mix.startSample * 2;
        let difference = 0;
        let power = 0;
        for (let i = from; i < to; i++) {
          difference = Math.max(
            difference,
            Math.abs(window[i - offset]! - full[i]!),
          );
          power += full[i]! ** 2;
        }
        expect({ start, end, num, fx, difference }).toEqual({
          start,
          end,
          num,
          fx,
          difference: 0,
        });
        // Silence on both sides would pass the comparison trivially.
        if (start !== 560) expect(power / (to - from)).toBeGreaterThan(1e-3);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
