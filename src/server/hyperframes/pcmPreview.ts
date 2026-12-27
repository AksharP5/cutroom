import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { parseFragment } from "parse5";
import type { PreviewTiming } from "../../shared/preview";
import { localMediaPath } from "../../shared/media";
import {
  AUDIO_SAMPLE_RATE,
  decimalFraction,
} from "../../shared/timeline/piece";
import { MAX_AUDIO_GAIN } from "@hyperframes/core/audio-gain";
import { fadeGain, readFadeSeconds } from "@hyperframes/core/audio-fade";
import type { AudioFades } from "@hyperframes/core/audio-fade";
import { mediaFingerprint } from "../media/cacheKeys";
import { isMkvRecording } from "../media/input";
import { fingerprint } from "./previewTiming";

const HEADER_LIMIT = 4096;
const OPEN_RANGE = 4 * 1024 * 1024;
const CHUNK = 512 * 1024;
const PCM_SUBTYPE = Buffer.from("0100000000001000800000aa00389b71", "hex");

const RATE = BigInt(AUDIO_SAMPLE_RATE);

/**
 * The sample a time names. The preview writes a clip's window as the floating-point seconds of its
 * exact frame, and a file saves source times to the microsecond, so a frame at 25, 30 or 60 fps is
 * that double or within half a microsecond of its sample. Anything further from a whole sample, such
 * as a frame at 29.97 fps, is a partial sample, which a hard cut must not round into or out of.
 */
function frame(value: string | null | undefined) {
  if (!value || !/^\d{1,6}(?:\.\d{1,24})?$/.test(value)) return NaN;
  const { n, d } = decimalFraction(value);
  const sample = (2n * n * RATE + d) / (2n * d);
  if (Number(sample) / AUDIO_SAMPLE_RATE === Number(value))
    return Number(sample);
  const error = n * RATE - sample * d;
  return (value.split(".")[1]?.length ?? 0) <= 6 &&
    2_000_000n * (error < 0n ? -error : error) <= RATE * d
    ? Number(sample)
    : NaN;
}

const plain = new Set([
  "id",
  "src",
  "preload",
  "crossorigin",
  "data-start",
  "data-duration",
  "data-end",
  "data-track-index",
  "data-media-start",
  "data-volume",
  "data-fade-in",
  "data-fade-out",
  "data-link",
  "data-audio-group",
  "data-hf-id",
  "data-hf-cutroom-clip-id",
  "data-hf-render-id",
  "data-hf-group-render-id",
]);

type Piece = {
  id: string;
  start: number;
  end: number;
  from: number;
  gain?: number;
  fades?: AudioFades;
};
export type PcmPlan = { key: string; pieces: Piece[] };
type Track = { src: string; group: string; pieces: Piece[] };

/** The first clip plays the whole track, so its own mixer gain must be unity. */
export function pcmTrack(timing: PreviewTiming, dependencies: string) {
  const tracks = new Map<string, Track | null>();
  for (const { id, html, values } of timing.clips) {
    if (!html?.startsWith("<audio ")) continue;
    const node = parseFragment(html).childNodes[0];
    if (!node || !("tagName" in node) || node.tagName !== "audio") continue;
    const attrs = new Map(node.attrs.map(({ name, value }) => [name, value]));
    const index = attrs.get("data-track-index");
    if (!index || tracks.get(index) === null) continue;
    const src = attrs.get("src");
    const group = attrs.get("data-audio-group");
    const track = tracks.get(index);
    const start = frame(values["data-start"]);
    const end = start + frame(values["data-duration"]);
    const from = frame(values["data-media-start"] ?? "0");
    const gain = Number.parseFloat(attrs.get("data-volume") ?? "1");
    const fadeIn = readFadeSeconds(attrs.get("data-fade-in"));
    const fadeOut = readFadeSeconds(attrs.get("data-fade-out"));
    if (
      !src ||
      !/^[^?#]+(?:\.wav|\.mkv\?cutroom-sound=1)$/i.test(src) ||
      !group ||
      (track && (track.src !== src || track.group !== group)) ||
      node.childNodes.length ||
      node.attrs.some(({ name, value }) =>
        name === "class" ? value.trim() !== "clip" : !plain.has(name),
      ) ||
      values["data-playback-start"] ||
      values["data-playback-rate"] ||
      !(gain >= 0 && gain <= MAX_AUDIO_GAIN) ||
      (!track && gain !== 1) ||
      start !== (track?.pieces.at(-1)?.end ?? 0) ||
      !(end > start) ||
      (values["data-end"] && frame(values["data-end"]) !== end) ||
      !Number.isFinite(from)
    ) {
      tracks.set(index, null);
      continue;
    }
    const current: Track = track ?? { src, group, pieces: [] };
    current.pieces.push({
      id,
      start,
      end,
      from,
      gain: gain === 1 ? undefined : gain,
      fades: fadeIn || fadeOut ? { fadeIn, fadeOut } : undefined,
    });
    if (!track) tracks.set(index, current);
  }
  for (const [index, track] of tracks) {
    if (!track || track.pieces.length < 2) continue;
    // The fingerprint and the resolved asset both name the file as it is on disk.
    const file = localMediaPath("index.html", track.src);
    if (!file) continue;
    const dependency = dependencies
      .split("\n")
      .find((line) => line.startsWith(file + "\0"));
    if (dependency)
      return {
        file,
        index,
        pieces: track.pieces,
        dependency,
        revision: timing.revision,
      };
  }
}

type Offer = NonNullable<ReturnType<typeof pcmTrack>>;
type Read = (first: number, last: number) => Promise<Response> | Response;
type SoundCopy = () => Promise<string | null | undefined>;
const identity = async (path: string) =>
  mediaFingerprint(path, await stat(path, { bigint: true }));

async function range(read: Read, first: number, last: number, size: number) {
  const response = await read(first, last);
  if (
    response.status !== 206 ||
    response.headers.get("Content-Range") !==
      `bytes ${first}-${last}/${size}` ||
    Number(response.headers.get("Content-Length")) !== last - first + 1
  ) {
    await response.body?.cancel();
    throw new Error("The preview could not read the WAV range.");
  }
  return response;
}

async function bytes(
  read: Read | string,
  first: number,
  last: number,
  size: number,
) {
  const body =
    typeof read === "string"
      ? Bun.file(read).slice(first, last + 1)
      : await range(read, first, last, size);
  const buffer = Buffer.from(await body.arrayBuffer());
  if (buffer.length !== last - first + 1)
    throw new Error("Incomplete WAV range.");
  return buffer;
}

async function openTrack(
  track: Offer,
  path: string,
  read: Read,
  soundCopy: SoundCopy,
) {
  const stamp = await identity(path);
  const info = await Bun.file(path).stat();
  if (
    track.dependency !==
    fingerprint(
      track.file,
      `${info.size}\0`,
      `${info.mtimeMs}:${info.ctimeMs}:${info.ino}:${info.dev}`,
    )
  )
    return;
  // A camera clip still names its MKV. Only the WAV pinned by the preview
  // has the samples on the source clock, and both files must stay current.
  const recording = isMkvRecording(track.file);
  const copy = recording ? await soundCopy() : undefined;
  if (recording && !copy) return;
  const copyStamp = copy ? await identity(copy) : undefined;
  const current = async () =>
    stamp === (await identity(path)) &&
    (!copy || copyStamp === (await identity(copy)));
  const size = copy ? Bun.file(copy).size : info.size;
  if (size < HEADER_LIMIT) return;
  const wav = await bytes(copy ?? read, 0, HEADER_LIMIT - 1, size);
  const channels = wav.readUInt16LE(22);
  const stride = wav.readUInt16LE(32);
  const bits = wav.readUInt16LE(34);
  if (
    !(await current()) ||
    wav.toString("latin1", 0, 4) !== "RIFF" ||
    wav.readUInt32LE(4) + 8 !== size ||
    wav.toString("latin1", 8, 16) !== "WAVEfmt " ||
    (channels !== 1 && channels !== 2) ||
    (bits !== 16 && bits !== 24) ||
    stride !== (bits / 8) * channels ||
    wav.readUInt32LE(24) !== AUDIO_SAMPLE_RATE ||
    wav.readUInt32LE(28) !== AUDIO_SAMPLE_RATE * stride
  )
    return;
  const format = wav.readUInt16LE(20);
  const formatSize = wav.readUInt32LE(16);
  // Cutroom's own 24-bit exports use WAVEFORMATEXTENSIBLE. Only accept
  // packed integer PCM with the usual mono or stereo channel order.
  if (format === 0xfffe) {
    const mask = wav.readUInt32LE(40);
    if (
      formatSize !== 40 ||
      wav.readUInt16LE(36) !== 22 ||
      wav.readUInt16LE(38) !== bits ||
      (mask !== 0 && mask !== (channels === 1 ? 4 : 3)) ||
      !wav.subarray(44, 60).equals(PCM_SUBTYPE)
    )
      return;
  } else if (format !== 1 || formatSize !== 16) return;
  let at = 20 + formatSize;
  while (
    at + 8 <= wav.length &&
    wav.toString("latin1", at, at + 4) === "LIST"
  ) {
    const length = wav.readUInt32LE(at + 4);
    at += 8 + length + (length % 2);
  }
  if (at + 8 > wav.length || wav.toString("latin1", at, at + 4) !== "data")
    return;
  const offset = at + 8;
  if (wav.readUInt32LE(at + 4) + offset !== size || (size - offset) % stride)
    return;
  // Float preserves the full integer source and boosted samples above unity
  // until the track and master faders have been applied.
  const mix = track.pieces.some(
    (piece) => piece.gain !== undefined || piece.fades,
  );
  const outputStride = mix ? channels * 4 : stride;
  const total = offset + track.pieces.at(-1)!.end * outputStride;
  if (
    // Odd-length mono data would need a RIFF pad byte.
    total % 2 !== 0 ||
    total > 0xffffffff ||
    track.pieces.some(
      ({ from, end, start }) => offset + (from + end - start) * stride > size,
    )
  )
    return;
  if (mix) {
    if (format === 0xfffe) {
      wav.writeUInt16LE(32, 38);
      wav.writeUInt32LE(3, 44); // KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
    } else wav.writeUInt16LE(3, 20);
    wav.writeUInt32LE(AUDIO_SAMPLE_RATE * outputStride, 28);
    wav.writeUInt16LE(outputStride, 32);
    wav.writeUInt16LE(32, 34);
  }
  wav.writeUInt32LE(total - 8, 4);
  wav.writeUInt32LE(total - offset, offset - 4);
  const key = createHash("sha256")
    .update(stamp)
    .update(copyStamp ?? "")
    .update(track.revision)
    .update(track.index)
    .digest("hex");
  return {
    track,
    path,
    key,
    current,
    copy,
    total,
    size,
    header: wav.subarray(0, offset),
    stride: outputStride,
    sourceStride: stride,
    sampleBytes: bits / 8,
  };
}

type Run = NonNullable<Awaited<ReturnType<typeof openTrack>>>;
export type PcmPreview = { offered?: Offer; active?: Run };

/** Range requests can start or end inside a sample. Scale complete frames, then return just the requested bytes. */
async function readPiece(
  run: Run,
  read: Read,
  piece: Piece,
  lo: number,
  hi: number,
) {
  const { stride, sourceStride, sampleBytes, copy, size } = run;
  const offset = run.header.length + piece.start * stride;
  const source = run.header.length + piece.from * sourceStride;
  if (stride === sourceStride)
    return bytes(
      copy ?? read,
      source + lo - offset,
      source + hi - offset - 1,
      size,
    );

  const first = Math.floor((lo - offset) / stride);
  const end = Math.ceil((hi - offset) / stride);
  const chunk = await bytes(
    copy ?? read,
    source + first * sourceStride,
    source + end * sourceStride - 1,
    size,
  );
  const output = Buffer.allocUnsafe((end - first) * stride);
  const { fades } = piece;
  const duration = piece.end - piece.start;
  const afterIn = (fades?.fadeIn ?? 0) * AUDIO_SAMPLE_RATE;
  const beforeOut = duration - (fades?.fadeOut ?? 0) * AUDIO_SAMPLE_RATE;
  const level = (piece.gain ?? 1) / 2 ** (8 * sampleBytes - 1);
  let input = 0;
  for (let i = first; i < end; i++) {
    const gain =
      fades && (i < afterIn || i > beforeOut)
        ? level *
          fadeGain(i / AUDIO_SAMPLE_RATE, duration / AUDIO_SAMPLE_RATE, fades)
        : level;
    const at = (i - first) * stride;
    for (let channel = at; channel < at + stride; channel += 4) {
      output.writeFloatLE(chunk.readIntLE(input, sampleBytes) * gain, channel);
      input += sampleBytes;
    }
  }
  const skip = lo - offset - first * stride;
  return output.subarray(skip, skip + hi - lo);
}

async function stream(run: Run, range: string | null, read: Read) {
  const { track, header, stride, total, current } = run;
  if (!(await current())) return new Response(null, { status: 409 });
  const match = range?.match(/^bytes=(\d*)-(\d*)$/);
  const first = match?.[1]
    ? Number(match[1])
    : Math.max(0, total - Number(match?.[2] ?? total));
  const last = Math.min(
    total - 1,
    match?.[1]
      ? match[2]
        ? Number(match[2])
        : first + OPEN_RANGE - 1
      : total - 1,
  );
  const headers = new Headers({
    "Content-Type": "audio/wav",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-cache",
    ETag: `"${run.key}"`,
  });
  if (range !== null && (!match || (!match[1] && !match[2]) || first > last)) {
    headers.set("Content-Range", `bytes */${total}`);
    return new Response(null, { status: 416, headers });
  }
  let position = first;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const end = Math.min(position + CHUNK, last + 1);
      const chunks = [header.subarray(position, end)];
      for (const piece of track.pieces) {
        const lo = Math.max(position, header.length + piece.start * stride);
        const hi = Math.min(end, header.length + piece.end * stride);
        if (lo >= hi) continue;
        chunks.push(await readPiece(run, read, piece, lo, hi));
      }
      // Check after reading too: never send a chunk assembled across a file replacement.
      if (!(await current()))
        throw new Error("The WAV changed during playback.");
      controller.enqueue(Buffer.concat(chunks));
      position = end;
      if (position > last) controller.close();
    },
  });
  headers.set("Content-Length", String(last - first + 1));
  if (range) headers.set("Content-Range", `bytes ${first}-${last}/${total}`);
  return new Response(body, { status: range ? 206 : 200, headers });
}

export async function pcmResponse(
  document: PcmPreview,
  asset: string,
  path: string,
  url: URL,
  request: Request,
  read: Read,
  soundCopy: SoundCopy,
) {
  const revision = url.searchParams.get("cutroom-pcm-plan");
  if (revision !== null) {
    const offer = document.offered;
    if (!offer || offer.file !== asset || offer.revision !== revision)
      return new Response(null, { status: 204 });
    const run = await openTrack(offer, path, read, soundCopy).catch(
      () => undefined,
    );
    if (!run || document.offered !== offer)
      return new Response(null, { status: 204 });
    document.active = run;
    return Response.json(
      { key: run.key, pieces: offer.pieces } satisfies PcmPlan,
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  // A newer timing offer may be discarded while this document still needs the next range.
  const run = document.active;
  if (
    !run ||
    run.track.file !== asset ||
    run.path !== path ||
    run.key !== url.searchParams.get("cutroom-pcm")
  )
    return new Response(null, { status: 404 });
  return stream(run, request.headers.get("Range"), read);
}
