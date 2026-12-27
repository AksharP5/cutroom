import { presentationTimeTolerance } from "../../shared/frames";
import { LIMITS } from "./mp4";
import type { ReadRange, VideoTrack } from "./mp4";

const BLOCK = 1 << 20;
/** Media bytes kept per source: a few seconds of camera footage either side of the playhead. */
const BLOCKS = 12;

/** Reads samples through 1 MiB blocks, so a GOP costs a request or two instead of one per frame. */
function blockReader(read: ReadRange, size: number) {
  const blocks = new Map<number, Promise<Uint8Array>>();
  let last = -1;
  const fetchBlock = (index: number) => {
    let found = blocks.get(index);
    if (found) blocks.delete(index);
    else {
      found = read(index * BLOCK, Math.min(size, (index + 1) * BLOCK));
      found.catch(() => blocks.delete(index));
    }
    blocks.set(index, found);
    while (blocks.size > BLOCKS) blocks.delete(blocks.keys().next().value!);
    return found;
  };
  const block = (index: number) => {
    const found = fetchBlock(index);
    // Reading on through a file, as playback does, starts the next block before it is needed.
    if (
      index === last + 1 &&
      (index + 1) * BLOCK < size &&
      !blocks.has(index + 1)
    )
      void fetchBlock(index + 1).catch(() => {});
    last = index;
    return found;
  };
  return async (offset: number, length: number) => {
    // The demuxer bounds samples by the file; this keeps a bad one from allocating anyway.
    if (length > LIMITS.sample || offset + length > size)
      throw new Error("A sample lies outside the file.");
    const first = Math.floor(offset / BLOCK);
    const last = Math.floor((offset + length - 1) / BLOCK);
    if (first === last) {
      const bytes = await block(first);
      return bytes.subarray(
        offset - first * BLOCK,
        offset - first * BLOCK + length,
      );
    }
    const out = new Uint8Array(length);
    for (let index = first; index <= last; index++) {
      const bytes = await block(index);
      const from = Math.max(offset, index * BLOCK);
      const to = Math.min(offset + length, (index + 1) * BLOCK);
      out.set(
        bytes.subarray(from - index * BLOCK, to - index * BLOCK),
        from - offset,
      );
    }
    return out;
  };
}

/** Decoded frames shared by every source. */
export const frameBudget = {
  /**
   * Bytes of decoded pictures held, across sources. In 1080p, the playing clip, the next one's
   * opening and the start of the one after take about 135 MiB.
   */
  limit:
    ("deviceMemory" in navigator && Number(navigator.deviceMemory) < 8
      ? 128
      : 256) << 20,
  used: 0,
};
/** Samples a run may feed past a frame that has not come out before it gives up on it. */
const PAST = 32;
/** Frames each decoder keeps: enough for a GOP's worth of reverse steps or a cut's opening. */
const KEPT = 40;
/** Frames that frame threading puts out past the last one asked for. */
const SURPLUS = 15;
/** Samples waiting for the decoder at most, so that it is never idle but can soon be stopped. */
const QUEUED = 16;
/** Frames decoded one after another before their speed says how fast this machine is. */
const TIMED = 16;
/** Gamuts and transfers that need Chrome's tone mapping, which a bitstream may name with no `colr`. */
const WIDE = new Set<string | null>(["bt2020", "smpte432", "pq", "hlg"]);

/**
 * One WebCodecs decoder for one file, however many clips play it. Frames are found by their
 * presentation index; a request decodes forward from where the decoder is when the frame lies
 * ahead in the same GOP, and otherwise from the keyframe that supplies its references.
 */
export class SourceDecoder {
  readonly #track: VideoTrack;
  readonly #sample: (offset: number, length: number) => Promise<Uint8Array>;
  readonly #config: VideoDecoderConfig;
  readonly #keep: number;
  /** Samples a reference frame can come out after its own, waiting for B-frames shown before it. */
  readonly #reorder: number;
  #decoder: VideoDecoder | null = null;
  /** Decode-order index of the next sample to send, or -1 when the next must be a keyframe. */
  #next = -1;
  /** The keyframe the current run of samples started from. */
  #runStart = -1;
  /** Leading pictures can lack references only in the first GOP of a discontinuous run. */
  #openingGop = false;
  /** Where the decoder is wanted: the last frame drawn, or the start of its latest prefetch. */
  #asked = 0;
  /** False while the playhead steps back, when the frames wanted next are the ones before. */
  #onward = true;
  /** The last frame drawn, which eviction keeps: an undo or a step back shows it again. */
  #drawn = -1;
  /** The frame the running request decodes towards, or -1. */
  #heading = -1;
  /** Newer lookahead replaces the remaining frames in this range. */
  #ahead: { from: number; next: number; to: number } | null = null;
  #prefetching = false;
  /** Frames a second one of the file's decoders puts out, as last measured. */
  readonly #pace: { fps: number };
  /** Frames out since the running request began, and when the first came. */
  #timed = { frames: 0, since: 0 };
  /** Set while nothing this decoder is on its way to will be shown. */
  #abandoned = false;
  /** A cut this decoder plays across: frames after `last` and before `next` are not shown. */
  #jump: { last: number; next: number } | null = null;
  /** The last opening decoded again because its end was evicted, by its first frame. */
  #restored = -1;
  /** Frame requests queued or decoding. */
  #requests = 0;
  /** Frames the current run has put out, so a sent frame is known to be in flight or gone. */
  readonly #produced = new Set<number>();
  readonly #frames = new Map<number, VideoFrame>();
  readonly #indexOf: ReadonlyMap<number, number>;
  /** Requests waiting for a frame; each gets its own reference, which eviction cannot close. */
  readonly #waiting = new Map<number, Set<(frame: VideoFrame) => void>>();
  #queue: Promise<unknown> = Promise.resolve();
  #error: Error | null = null;
  /** Set for good once a frame shows the file is one the pipeline must not draw. */
  #refused: Error | null = null;
  /**
   * Frames the decoder never puts out from any keyframe, such as a B-frame that refers to a picture
   * before the file's first. A paused <video> keeps showing the frame
   * before, and so does the pipeline.
   */
  readonly #missing = new Set<number>();
  /** A decoded picture's size, which 10-bit footage doubles. */
  #frameBytes = 0;
  readonly #closing = new AbortController();

  private constructor(
    track: VideoTrack,
    sample: ReturnType<typeof blockReader>,
    indexOf: ReadonlyMap<number, number>,
    colour: VideoColorSpaceInit,
    pace: { fps: number },
    shortWindow: "scrub" | "audition" | false,
  ) {
    this.#pace = pace;
    this.#track = track;
    let latest = -1;
    this.#reorder = 0;
    for (const sample of track.shown) {
      latest = Math.max(latest, sample);
      this.#reorder = Math.max(this.#reorder, latest - sample);
    }
    // Scrubbing can decode its keyframes again. A warmed take follows only the current window.
    this.#keep =
      shortWindow === "scrub" ? 4 : shortWindow === "audition" ? 8 : KEPT;
    this.#sample = sample;
    this.#indexOf = indexOf;
    this.#config = {
      codec: track.codec,
      description: track.description,
      codedWidth: track.width,
      codedHeight: track.height,
      colorSpace: colour,
      // The editor's <video> decodes in software on Linux; matching it keeps colours identical.
      hardwareAcceleration: "prefer-software",
      // Frame threading, as the editor's <video> decodes: low-latency decoding kept up with 4K60
      // only 1.5 times over, and playback fell behind it to 2 pictures a second.
      optimizeForLatency: Boolean(shortWindow),
    };
  }

  /** Independent decoder runs over one sample index and one cache of compressed bytes. */
  static forTrack(
    track: VideoTrack,
    read: ReadRange,
    size: number,
    colour: VideoColorSpaceInit,
  ) {
    const sample = blockReader(read, size);
    const indexOf = new Map<number, number>();
    for (const [index, sampleIndex] of track.shown.entries())
      indexOf.set(Math.round(track.samples[sampleIndex]!.time * 1e6), index);
    const pace = { fps: 150 };
    return (window: "scrub" | "audition" | false = false) =>
      new SourceDecoder(track, sample, indexOf, colour, pace, window);
  }

  static supported(track: VideoTrack) {
    return VideoDecoder.isConfigSupported({
      codec: track.codec,
      description: track.description,
      codedWidth: track.width,
      codedHeight: track.height,
      hardwareAcceleration: "prefer-software",
    }).then((support) => support.supported === true);
  }

  #create() {
    const decoder = new VideoDecoder({
      output: (frame) => this.#output(frame),
      error: (error) => {
        this.#error = error instanceof Error ? error : new Error(String(error));
        this.#next = -1;
      },
    });
    decoder.configure(this.#config);
    return decoder;
  }

  #output(frame: VideoFrame) {
    const { primaries, transfer } = frame.colorSpace;
    if (WIDE.has(primaries) || WIDE.has(transfer)) {
      frame.close();
      this.#refused = this.#error = new Error(
        "Wide-gamut and HDR video stays with HyperFrames.",
      );
      return;
    }
    const now = performance.now();
    if (this.#timed.frames++ === 0) this.#timed.since = now;
    else if (this.#timed.frames > TIMED)
      this.#pace.fps =
        ((this.#timed.frames - 1) * 1000) / (now - this.#timed.since);
    const index = this.#indexOf.get(frame.timestamp);
    if (
      index === undefined ||
      this.#closing.signal.aborted ||
      this.#frames.has(index)
    ) {
      frame.close();
      return;
    }
    this.#produced.add(index);
    if (this.#jump && index > this.#jump.last && index < this.#jump.next) {
      for (const wake of this.#waiting.get(index) ?? []) wake(frame.clone());
      this.#waiting.delete(index);
      frame.close();
      return;
    }
    this.#frames.set(index, frame);
    this.#frameBytes = frame.allocationSize();
    frameBudget.used += this.#frameBytes;
    while (this.#frames.size > this.#keep && this.evictOldest(frame));
    evict(this, frame);
    for (const wake of this.#waiting.get(index) ?? []) wake(frame.clone());
    this.#waiting.delete(index);
  }

  /**
   * How many of `count` frames a prefetch may decode: this decoder's share of the budget at the
   * file's frame size, less the frames that come out past the last one asked for. Going over would
   * evict frames still to be shown, and getting one back means decoding from its keyframe.
   */
  room(count: number) {
    const { width, height } = this.#track;
    const bytes = this.#frameBytes || width * height * 1.5;
    const inUse = [...sources].filter(
      (source) => (lastDraw.get(source) ?? 0) >= draws - 1,
    );
    const share = frameBudget.limit / Math.max(1, inUse.length) / bytes;
    return Math.min(count, Math.max(4, Math.floor(share) - SURPLUS));
  }

  /** Clockwise degrees the file shows its stored pictures turned by. */
  get rotation() {
    return this.#track.rotation;
  }

  get frameCount() {
    return this.#track.shown.length;
  }

  get firstTime() {
    const { shown, samples } = this.#track;
    return samples[shown[0]!]!.time;
  }

  /** The presentation index shown at a media time, as a paused `<video>` shows it. */
  indexAt(time: number) {
    const { shown, samples } = this.#track;
    let low = 0;
    let high = shown.length - 1;
    if (time < samples[shown[0]!]!.time) return 0;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (samples[shown[middle]!]!.time <= time + presentationTimeTolerance)
        low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /** A clone of the frame to draw, which the caller closes. */
  frame(index: number): Promise<VideoFrame> {
    if (this.#refused) return Promise.reject(this.#refused);
    while (this.#missing.has(index)) index--;
    if (index !== this.#drawn) this.#onward = index > this.#drawn;
    if (this.#jump && (index < this.#drawn || index > this.#jump.last))
      this.#jump = null;
    this.#drawn = index;
    this.#asked = index;
    if (this.#ahead && index > this.#ahead.next) this.#ahead = null;
    this.use();
    const cached = this.#touch(index);
    if (cached) return Promise.resolve(cached.clone());
    // A run on its way to a later frame puts this one out first: wait for it there rather than
    // behind the work queued after it.
    if (this.#heading >= index && this.reaches(index)) {
      const arrived = this.#arrival(index);
      if (arrived) return arrived;
    }
    return this.#enqueue(index);
  }

  #enqueue(index: number) {
    this.#requests++;
    const run = this.#queue
      .then(() => this.#decode(index))
      .finally(() => this.#requests--);
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Whether a request would wait behind a frame request or a prefetch this decoder is working on. */
  get busy() {
    return this.#requests > 0 || this.#prefetching;
  }

  get queueSize() {
    return this.#decoder?.decodeQueueSize ?? 0;
  }

  /** Marks the source as in use by the current draw, so its frames are not idle. */
  use() {
    this.#abandoned = false;
    lastDraw.set(this, draws);
  }

  /** Stops decoding toward an opening, until the decoder is used again. */
  abandon() {
    if (!this.#prefetching || this.#requests > 0) return;
    this.#ahead = null;
    this.#abandoned = true;
  }

  /** The frame as the current run puts it out, or null when the run ends without it. */
  #arrival(index: number): Promise<VideoFrame> | null {
    const running = this.#queue;
    return new Promise<VideoFrame>((resolve, reject) => {
      const waiters = this.#waiting.get(index) ?? new Set();
      const wake = (frame: VideoFrame) => {
        waiters.delete(wake);
        resolve(frame);
      };
      waiters.add(wake);
      this.#waiting.set(index, waiters);
      // Should the run stop short of it, decode it in turn.
      void running.then(() => {
        if (!waiters.delete(wake)) return;
        const cached = this.#touch(index);
        if (cached) resolve(cached.clone());
        else this.#enqueue(index).then(resolve, reject);
      });
    });
  }

  has(index: number) {
    return this.#frames.has(index);
  }

  #keyFor(target: number, preroll = false) {
    const { samples } = this.#track;
    let key = target;
    while (key > 0 && !samples[key]!.key) key--;
    // An open GOP can store a B-frame after its keyframe that presents before it.
    // That leading picture can reference the previous GOP.
    if (key > 0 && (preroll || samples[target]!.time < samples[key]!.time)) {
      do key--;
      while (key > 0 && !samples[key]!.key);
    }
    return key;
  }

  /** How many frames come out before this one when decoding starts at its keyframe. */
  preroll(index: number) {
    const target = this.#track.shown[index];
    return target === undefined ? 0 : target - this.#keyFor(target);
  }

  /** Seconds until this decoder has the frame, if it sets off now. */
  secondsTo(index: number) {
    if (this.#frames.has(index)) return 0;
    const frames = this.reaches(index)
      ? Math.max(0, this.#track.shown[index]! - this.#next)
      : this.preroll(index);
    return frames / this.#pace.fps;
  }

  /** Frames a second the file plays. */
  get #rate() {
    const { samples, shown } = this.#track;
    return samples.length / samples[shown.at(-1)!]!.time;
  }

  /** Whether decoding the file leaves time to spare while it plays, as far as measured. */
  get keepsUp() {
    return this.#pace.fps > this.#rate * 1.25;
  }

  /** Seconds the picture would hold at a cut played across with `held` frames in hand. */
  holdAcross({ last, next }: { last: number; next: number }, held: number) {
    return Math.max(0, (next - last - 1) / this.#pace.fps - held / this.#rate);
  }

  /** Whether this decoder reaches the frame without starting again from a keyframe. */
  reaches(index: number) {
    const target = this.#track.shown[index];
    if (target === undefined || this.#runStart < 0) return false;
    const key = this.#keyFor(target);
    // Sent and still in flight, or ahead in a run that has reached its GOP.
    if (this.#runStart > key) return false;
    return target < this.#next ? !this.#produced.has(index) : key <= this.#next;
  }

  #restart(key: number) {
    this.#next = key;
    this.#runStart = key;
    this.#openingGop = key > 0;
    this.#heading = -1;
    this.#produced.clear();
  }

  #touch(index: number) {
    const frame = this.#frames.get(index);
    if (!frame) return null;
    // Map order is recency: the oldest drawn frame is evicted first.
    this.#frames.delete(index);
    this.#frames.set(index, frame);
    return frame;
  }

  async #decode(index: number, retried = false): Promise<VideoFrame> {
    if (this.#closing.signal.aborted)
      throw new Error("The decoder was closed.");
    if (this.#refused) throw this.#refused;
    while (this.#missing.has(index)) index--;
    const cached = this.#touch(index);
    if (cached) return cached.clone();
    if (!this.#decoder || this.#error || this.#decoder.state === "closed") {
      this.#error = null;
      this.#decoder = this.#create();
      this.#restart(-1);
    }
    const decoder = this.#decoder;
    const { samples, shown } = this.#track;
    const target = shown[index]!;
    // A file can still require preroll for a picture that presents after its keyframe.
    const key = this.#keyFor(target, retried);
    let gopEnd = target + 1;
    while (gopEnd < samples.length && !samples[gopEnd]!.key) gopEnd++;
    // A sample in flight comes out on its own; one ahead in the same run is fed forward.
    // Anything else starts at its keyframe, which the decoder takes at any point.
    if (!this.reaches(index)) this.#restart(key);
    this.#heading = Math.max(this.#heading, index);
    this.#timed.frames = 0;
    let got: VideoFrame | null = null;
    let wake!: (frame: VideoFrame) => void;
    const arrived = new Promise<void>((resolve) => {
      wake = (frame) => {
        if (got) frame.close();
        else got = frame;
        resolve();
      };
    });
    const waiters = this.#waiting.get(index) ?? new Set();
    waiters.add(wake);
    this.#waiting.set(index, waiters);
    const landed = () => got;
    const send = async (until: number) => {
      while (this.#next < until) {
        const sample = samples[this.#next]!;
        if (sample.key && this.#next > this.#runStart) this.#openingGop = false;
        // A discontinuous run lacks references for its opening GOP's leading pictures.
        // Submitting them can return pixels from the old GOP under the new timestamp.
        if (
          this.#openingGop &&
          !sample.key &&
          sample.time < samples[this.#runStart]!.time
        ) {
          this.#next++;
          continue;
        }
        await this.#taken(decoder, QUEUED);
        const data = await this.#sample(sample.offset, sample.size);
        if (this.#closing.signal.aborted)
          throw new Error("The decoder was closed.");
        if (this.#abandoned) {
          this.#heading = -1;
          throw new Error("Nothing needs the frame.");
        }
        decoder.decode(
          new EncodedVideoChunk({
            type: sample.key ? "key" : "delta",
            timestamp: Math.round(sample.time * 1e6),
            data,
          }),
        );
        this.#next++;
      }
    };
    const flush = async () => {
      await decoder.flush();
      // A flush ends the run even if the next sample is already a keyframe.
      this.#restart(
        this.#next === gopEnd && gopEnd < samples.length ? gopEnd : -1,
      );
    };
    try {
      // Frame threading holds a few frames, so keep feeding until it lands, on into the next
      // GOP, which starts with its own keyframe. Only the file's end needs a flush: a flush
      // ends the run, and the next frame would be decoded again from the keyframe. A frame the
      // preceding request already sent often arrives without more input. Feeding more for each
      // of those frames builds a backlog and can force a flush.
      // A low-latency decoder of a track without reordering, such as the scrub proxy, puts each
      // frame out as it decodes: feeding past it is wasted work. A reference frame waits for the
      // B-frames shown before it, so the first feed reaches past them.
      const step =
        this.#config.optimizeForLatency && this.#reorder === 0 ? 1 : 4;
      if (this.#next > target)
        await Promise.race([arrived, this.#drained(decoder)]);
      while (!landed() && !this.#frames.has(index) && !this.#error) {
        // Long past the frame without it: it was dropped, so decode it again from its keyframe.
        if (this.#next >= samples.length || this.#next > target + PAST) {
          await flush();
          break;
        }
        await send(
          Math.min(
            samples.length,
            Math.max(this.#next, target + this.#reorder) + step,
          ),
        );
        await Promise.race([arrived, this.#drained(decoder)]);
      }
    } catch (error) {
      landed()?.close();
      throw error;
    } finally {
      waiters.delete(wake);
    }
    if (got) return got;
    if (this.#error) throw this.#error;
    const frame = this.#touch(index);
    if (frame) return frame.clone();
    if (retried) {
      if (index === 0)
        throw new Error("The decoder did not produce the frame.");
      this.#missing.add(index);
      return this.#decode(index - 1);
    }
    // Decoded and dropped again before it was drawn: decode it once more on its own.
    this.#restart(-1);
    return this.#decode(index, true);
  }

  /** Resolves once every sample sent has decoded and its output had a moment to arrive. */
  async #drained(decoder: VideoDecoder) {
    await this.#taken(decoder, 0);
    await new Promise((resolve) => setTimeout(resolve, 4));
  }

  /** Resolves once at most `left` of the samples sent wait to be decoded. */
  async #taken(decoder: VideoDecoder, left: number) {
    const { signal } = this.#closing;
    while (
      !signal.aborted &&
      decoder.decodeQueueSize > left &&
      decoder.state === "configured"
    )
      await new Promise<void>((resolve) => {
        const done = () => {
          decoder.removeEventListener("dequeue", done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        decoder.addEventListener("dequeue", done, { once: true });
        signal.addEventListener("abort", done, { once: true });
      });
  }

  /**
   * Plays across a cut: after `last`, prefetching goes on at `next`, and the frames between are
   * decoded but not kept.
   */
  playAcross(jump: { last: number; next: number } | null) {
    this.#jump = jump && jump.next > jump.last + 1 ? jump : null;
  }

  get #skipped() {
    return this.#jump ? this.#jump.next - this.#jump.last - 1 : 0;
  }

  /**
   * Decodes `from` through `to` ahead of the clock, so the frames are ready when it reaches them.
   * Across a cut, `to` counts the frames shown.
   * A prefetch still waiting to start takes the new range instead, so they never pile up.
   */
  prefetch(from: number, to = from) {
    from = Math.max(0, from);
    if (this.#jump && to > this.#jump.last) {
      const skipped = this.#skipped;
      to += skipped;
      if (from > this.#jump.last) from += skipped;
    }
    to = Math.min(to, this.frameCount - 1);
    if (from > to) return;
    this.use();
    this.#onward = true;
    this.#ahead = { from, next: from, to };
    if (this.#prefetching) return;
    this.#prefetching = true;
    void this.#prefetch().catch(() => {});
  }

  /**
   * Decodes a clip's opening, `from` through `to`, unless it is here or on its way. Call it on each
   * draw until the clip starts, as eviction can take the opening's end.
   */
  prepare(from: number, to: number) {
    this.#jump = null;
    to = Math.min(to, this.frameCount - 1);
    let next = from;
    while (next <= to && (this.#frames.has(next) || this.#missing.has(next)))
      next++;
    if (next > to || (this.#heading >= next && this.reaches(next))) return;
    // Getting an evicted end back takes the whole way from the keyframe. When it is evicted again,
    // there is no room for it.
    if (next > from && this.#produced.has(next)) {
      if (this.#restored === from) return;
      this.#restored = from;
    }
    this.prefetch(from, to);
  }

  async #prefetch() {
    try {
      while (this.#ahead && !this.#closing.signal.aborted) {
        // Queue one picture at a time. A draw requested while this picture is decoding
        // gets the decoder before the remainder of the lookahead.
        const run = this.#queue.then(async () => {
          const range = this.#ahead;
          if (!range || this.#closing.signal.aborted) return;
          const { from, to } = range;
          this.#asked = from;
          const after = (index: number) =>
            index === this.#jump?.last ? this.#jump.next : index + 1;
          while (range.next <= to && this.#frames.has(range.next))
            range.next = after(range.next);
          const index = range.next;
          range.next = after(index);
          if (range.next > to) this.#ahead = null;
          if (index <= to) (await this.#decode(index)).close();
        });
        this.#queue = run.catch(() => {});
        await run;
      }
    } finally {
      this.#prefetching = false;
    }
  }

  /**
   * The cached frame furthest from where this decoder is wanted, other than `keep`, and how far.
   * Frames the playhead moves away from count as further than any ahead of it: they are rarely
   * shown again, while one evicted before it is shown has to be decoded again from its keyframe.
   */
  furthest(keep: VideoFrame, preserveDrawn = true) {
    let found: { index: number; distance: number } | null = null;
    for (const [index, frame] of this.#frames) {
      if (frame === keep || (preserveDrawn && index === this.#drawn)) continue;
      const beyond =
        this.#jump &&
        index >= this.#jump.next &&
        this.#asked <= this.#jump.last;
      const distance =
        Math.abs(index - this.#asked) - (beyond ? this.#skipped : 0);
      const passed = index >= this.#asked !== this.#onward;
      const score = passed ? distance + this.frameCount : distance;
      if (!found || score > found.distance) found = { index, distance: score };
    }
    return found;
  }

  release(index: number) {
    const frame = this.#frames.get(index)!;
    this.#frames.delete(index);
    frameBudget.used -= frame.allocationSize();
    frame.close();
  }

  /** Releases the cached frame furthest from where it is wanted. False when none is left. */
  evictOldest(keep: VideoFrame, preserveDrawn = true) {
    const found = this.furthest(keep, preserveDrawn);
    if (found) this.release(found.index);
    return found !== null;
  }

  close() {
    this.#closing.abort();
    for (const frame of this.#frames.values()) {
      frameBudget.used -= frame.allocationSize();
      frame.close();
    }
    this.#frames.clear();
    sources.delete(this);
    if (this.#decoder && this.#decoder.state !== "closed")
      this.#decoder.close();
  }
}

const sources = new Set<SourceDecoder>();
/** The pipeline's draws so far. A source no draw has used since the one before last is idle. */
let draws = 0;
const lastDraw = new WeakMap<SourceDecoder, number>();
/** Starts a draw: sources it and the draw before it do not use become idle. */
export function nextDraw() {
  draws++;
}
/**
 * Over budget, idle sources give up their frames first, the longest idle first, such as a clip
 * already played past. Then the frame furthest from where its decoder is wanted goes, in any
 * source, so frames a lane has prepared, such as the next step's or a clip's opening, outlast
 * frames another lane passed through on its way from a keyframe or has already shown. Each lane's
 * last drawn picture goes last, and the frame just decoded stays: a request may be waiting for it.
 */
function evict(from: SourceDecoder, keep: VideoFrame) {
  sources.add(from);
  if (frameBudget.used <= frameBudget.limit) return;
  const used = (source: SourceDecoder) => lastDraw.get(source) ?? 0;
  while (frameBudget.used > frameBudget.limit) {
    let victim: { source: SourceDecoder; index: number; score: number } | null =
      null;
    for (const source of sources) {
      const found = source.furthest(keep);
      if (!found) continue;
      // Idle sources score above any distance, the longest idle highest.
      const score =
        used(source) < draws - 1
          ? Number.MAX_SAFE_INTEGER - used(source)
          : found.distance;
      if (!victim || score > victim.score)
        victim = { source, index: found.index, score };
    }
    if (!victim) break;
    victim.source.release(victim.index);
  }
  // A lane's last drawn picture can still be on screen, so it goes last. One
  // per lane can exceed the budget on projects with many files: keep them only
  // while there is room, the source used least recently giving its up first.
  const order = [...sources].sort((a, b) => used(a) - used(b));
  for (const victim of order) {
    if (frameBudget.used <= frameBudget.limit) break;
    victim.evictOldest(keep, false);
  }
}
