import { expect } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Grade } from "../src/shared/timeline/grade";
import type { Fps } from "../src/shared/timeline/schema";
import { defaultTitle } from "../src/shared/timeline/title";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import {
  transitionAttributes,
  transitionStyle,
} from "../src/server/timeline/transitions";

export const WIDTH = 640;
export const HEIGHT = 360;
/** Each source frame shows its own number as 16 bits across the top band, white for 1. */
export const BAND = 32;

export async function command(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [bytes, error, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(error);
  return Buffer.from(bytes);
}

export const BT709 =
  "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv";
export const UNTAGGED = "format=yuv420p";
/** A PNG without colour chunks, which the browser draws as stored. */
export const UNTAGGED_RGB =
  "setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown";

export async function source(
  path: string,
  size: string,
  rate: string,
  colour: string,
  audio = false,
) {
  const width = Number(size.split("x")[0]);
  const band = (BAND * width) / WIDTH;
  const bits = Array.from(
    { length: 16 },
    (_, bit) =>
      `drawbox=x=${(bit * width) / 16}:y=0:w=${width / 16}:h=${band}:color=white:t=fill:enable='eq(mod(floor(n/${2 ** bit})\\,2)\\,1)'`,
  );
  await command([
    "ffmpeg",
    ...["-v", "error", "-nostdin", "-f", "lavfi", "-i"],
    `testsrc2=size=${size}:rate=${rate}:duration=5`,
    ...(audio
      ? [
          "-f",
          "lavfi",
          "-i",
          "aevalsrc=0.3*sin(2*PI*(200*t+60*t*t)):s=48000:d=5",
        ]
      : []),
    "-vf",
    `drawbox=x=0:y=0:w=${width}:h=${band}:color=black:t=fill,${bits.join(",")},${colour}`,
    ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "12", "-g", "15"],
    ...(audio ? ["-c:a", "aac", "-b:a", "192k", "-shortest"] : ["-an"]),
    path,
  ]);
}

export const decode = async (path: string) =>
  new Uint8Array(
    await command([
      "ffmpeg",
      ...["-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgb24"],
      "pipe:1",
    ]),
  );
export const sound = async (path: string) => {
  const bytes = await command([
    "ffmpeg",
    ...["-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "48000"],
    ...["-f", "f32le", "pipe:1"],
  ]);
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
};
/** Where a point of the source picture lands in the output frame. */
export type Drawn = (x: number, y: number) => [number, number];
/**
 * The number burned into the frame's band; cells drawn outside the frame read as zero. Too few
 * cells in frame would read the same on any frame, so that throws.
 */
export const frameNumber = (
  frame: Uint8Array,
  drawn: Drawn = (x, y) => [x, y],
) => {
  let value = 0;
  let seen = 0;
  for (let bit = 0; bit < 16; bit++) {
    const [x, y] = drawn((bit + 0.5) * (WIDTH / 16), BAND / 2).map(Math.round);
    if (x! < 0 || y! < 0 || x! >= WIDTH || y! >= HEIGHT) continue;
    seen++;
    const at = (y! * WIDTH + x!) * 3;
    if (frame[at]! + frame[at + 1]! + frame[at + 2]! > 3 * 128)
      value |= 1 << bit;
  }
  if (seen < 8)
    throw new Error(`Only ${seen} frame-number cells are in frame.`);
  return value;
};

type Clip = { src: string; start: number; frames: number; mediaStart: number };
/** Where a lower-left title of one 64 px line draws: 6% from the left, 27% from the bottom. */
const TITLE_BOX = { left: 36, top: 191, right: 368, bottom: 259 };

/**
 * The document Cutroom writes for linked cuts over a music bed, at the given rate, with optional
 * picture-only b-roll on the track above and a title on the track above that. A grade applies to
 * the cuts, and a look is an adjustment layer over everything until `lookEnd`. A punch-in scales
 * a cut about the frame's centre and moves it by `x` and `y` pixels, and a dissolve brings a cut
 * in over the one before it, which it overlaps.
 */
export function project(
  fps: Fps,
  clips: Clip[],
  extras: {
    broll?: Clip;
    titles?: { start: number; frames: number }[];
    grade?: Grade;
    look?: Grade;
    lookEnd?: number;
    punch?: Partial<Record<number, { scale: number; x: number; y: number }>>;
    dissolve?: { clip: number; frames: number };
  } = {},
) {
  const seconds = (frames: number) =>
    String(Math.round(((frames * fps.den) / fps.num) * 1e6) / 1e6);
  const end = Math.max(...clips.map((clip) => clip.start + clip.frames));
  const timing = (clip: Clip) =>
    `data-start="${seconds(clip.start)}" data-duration="${seconds(clip.frames)}" data-media-start="${clip.mediaStart}"`;
  const grade = extras.grade
    ? ` data-color-grading="${JSON.stringify(extras.grade).replaceAll('"', "&quot;")}"`
    : "";
  const transition = (index: number) => {
    const { dissolve } = extras;
    const edge =
      dissolve?.clip === index
        ? "in"
        : dissolve?.clip === index + 1
          ? "out"
          : null;
    if (!dissolve || !edge) return "";
    return transitionAttributes(
      edge,
      { kind: "dissolve", duration: dissolve.frames, alignment: "center" },
      edge === "out",
      fps,
    )
      .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
      .join("");
  };
  const pictures = clips.map((clip, index) => {
    const punch = extras.punch?.[index];
    return `<video id="v${index}" src="${clip.src}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain${punch ? `;scale:${punch.scale}" data-x="${punch.x}" data-y="${punch.y}" data-hf-edit-base-x="0" data-hf-edit-base-y="0` : ""}" ${timing(clip)} data-track-index="0"${grade}${transition(index)} muted></video>`;
  });
  const voice = clips[0]!;
  if (extras.broll)
    pictures.push(
      `<video id="broll" src="${extras.broll.src}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain" ${timing(extras.broll)} data-track-index="1" muted></video>`,
    );
  for (const [index, title] of (extras.titles ?? []).entries())
    pictures.push(
      `<div id="title-${index}" class="clip" data-start="${seconds(title.start)}" data-duration="${seconds(title.frames)}" data-track-index="2"${titleAttributes(
        defaultTitle(fps),
        fps,
      )
        .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
        .join("")}>${index ? "Alex Rivera<br>Producer" : "Alex Rivera"}</div>`,
    );
  if (extras.look)
    pictures.push(
      `<div id="look" class="clip" data-start="0" data-duration="${seconds(extras.lookEnd ?? end)}" data-track-index="3" data-cutroom-adjustment data-color-grading="${JSON.stringify(extras.look).replaceAll('"', "&quot;")}"></div>`,
    );
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8">
<style>* { box-sizing: border-box; } html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; } body { background: #111111; } .stage { position: relative; width: 100%; height: 100%; overflow: hidden; }</style>${extras.titles ? titleStyle([]) : ""}${extras.dissolve ? transitionStyle() : ""}</head>
<body><main id="main" data-composition-id="main" data-no-timeline data-width="${WIDTH}" data-height="${HEIGHT}" data-duration="0" class="stage">
${pictures.join("\n")}
<audio id="voice" src="${voice.src}" ${timing(voice)} data-track-index="1"></audio>
<audio id="bed" src="bed.wav" data-start="0" data-duration="${seconds(end)}" data-track-index="2" data-volume="0.5"></audio>
</main></body></html>`;
}

/**
 * The browser-free export of every frame must match frame capture: the same source frame in
 * every output frame, the same colours, and the same sound at the same samples.
 *
 * Pixel tolerance: capture reads each source frame through a JPEG extraction and a JPEG
 * screenshot, so its frames carry about 1.5/255 of mean error that FFmpeg's direct frames do not
 * (on the interview, direct frames are 48 dB from the source and captured ones 34 dB). A wrong
 * matrix, range, scale or offset moves frames by 5/255 or more, and a wrong frame by far more.
 */
export async function expectParity(
  direct: string,
  capture: string,
  frames: number,
  drawn: (frame: number) => Drawn | undefined = () => undefined,
  titled: (frame: number) => boolean = () => false,
) {
  const [a, b] = await Promise.all([decode(direct), decode(capture)]);
  const size = WIDTH * HEIGHT * 3;
  expect(a.length / size).toBe(frames);
  expect(b.length / size).toBe(frames);
  for (let frame = 0; frame < frames; frame++) {
    const x = a.subarray(frame * size, (frame + 1) * size);
    const y = b.subarray(frame * size, (frame + 1) * size);
    expect(frameNumber(x, drawn(frame)), `frame ${frame}`).toBe(
      frameNumber(y, drawn(frame)),
    );
    const bias = [0, 0, 0];
    let difference = 0;
    for (let i = 0; i < size; i++) {
      bias[i % 3]! += x[i]! - y[i]!;
      difference += Math.abs(x[i]! - y[i]!);
    }
    expect(difference / size, `frame ${frame} difference`).toBeLessThan(4);
    for (const channel of bias)
      expect(
        Math.abs(channel / (size / 3)),
        `frame ${frame} bias`,
      ).toBeLessThan(1.5);
    if (!titled(frame)) continue;
    // The title is a small part of the frame, so its box gets limits of its own: a title
    // a stop off moves the box by about 14/255, and capture's noise by less than 3/255.
    const box = [0, 0, 0];
    let boxDifference = 0;
    for (let row = TITLE_BOX.top; row < TITLE_BOX.bottom; row++)
      for (
        let i = (row * WIDTH + TITLE_BOX.left) * 3;
        i < (row * WIDTH + TITLE_BOX.right) * 3;
        i++
      ) {
        box[i % 3]! += x[i]! - y[i]!;
        boxDifference += Math.abs(x[i]! - y[i]!);
      }
    const samples =
      (TITLE_BOX.right - TITLE_BOX.left) * (TITLE_BOX.bottom - TITLE_BOX.top);
    expect(
      boxDifference / (3 * samples),
      `frame ${frame} title difference`,
    ).toBeLessThan(5);
    for (const channel of box)
      expect(
        Math.abs(channel / samples),
        `frame ${frame} title bias`,
      ).toBeLessThan(2.5);
  }
  const [heard, reference] = await Promise.all([sound(direct), sound(capture)]);
  expect(heard.length).toBe(reference.length);
  let signal = 0;
  let noise = 0;
  for (let i = 0; i < reference.length; i++) {
    signal += reference[i]! ** 2;
    noise += (heard[i]! - reference[i]!) ** 2;
  }
  // Two AAC encodes of the same mix differ by about -40 dB; one sample of lag on the chirp costs far more.
  expect(10 * Math.log10(signal / noise)).toBeGreaterThan(30);
}

/** A 40-frame white clip with titles at frames 5 and 25 and no voice, written into `root`. */
export async function titledProject(root: string, fps: Fps) {
  await command([
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=white:size=${WIDTH}x${HEIGHT}:rate=30`,
    "-frames:v",
    "40",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    join(root, "picture.mp4"),
  ]);
  await command([
    "ffmpeg",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc",
    "-t",
    "2",
    join(root, "bed.wav"),
  ]);
  const html = project(
    fps,
    [{ src: "picture.mp4", start: 0, frames: 40, mediaStart: 0 }],
    {
      titles: [
        { start: 5, frames: 6 },
        { start: 25, frames: 6 },
      ],
    },
  ).replace(/<audio id="voice"[^>]*><\/audio>/, "");
  await writeFile(join(root, "index.html"), html);
}

/** An APP1 segment holding only an EXIF orientation. */
function exif(orientation: number) {
  const tiff = Buffer.alloc(26);
  tiff.write("MM\0*", 0, "latin1");
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12);
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([header, body]);
}

/** The JPEG, stored with an EXIF orientation. */
export const withOrientation = (jpeg: Buffer, orientation: number) =>
  Buffer.concat([jpeg.subarray(0, 2), exif(orientation), jpeg.subarray(2)]);

/** The PNG with one more chunk after its header. */
export function pngWith(png: Buffer, type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}
