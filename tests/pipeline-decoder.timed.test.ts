import { expect, test } from "bun:test";
import {
  SourceDecoder,
  frameBudget,
  nextDraw,
} from "../src/client/pipeline/decoder";
import type { VideoTrack } from "../src/client/pipeline/mp4";

const RATE = 60;
const frameOf = (timestamp: number) => Math.round((timestamp * RATE) / 1e6);

class Frame {
  readonly colorSpace = { primaries: null, transfer: null };
  constructor(readonly timestamp: number) {}
  allocationSize() {
    return 128;
  }
  clone() {
    return new Frame(this.timestamp);
  }
  close() {}
}

/**
 * A stand-in for WebCodecs' decoder. With `held` above zero it behaves like frame threading and
 * reordering: a frame comes out only once that many later samples were sent, or on a flush, and
 * frames come out in presentation order. `sent` records when each sample was sent.
 */
function fakeCodecs(held = 0) {
  const decoded: number[] = [];
  const sent: number[] = [];
  const started = Promise.withResolvers<void>();
  class Decoder extends EventTarget {
    state: CodecState = "unconfigured";
    decodeQueueSize = 0;
    #pending = Promise.resolve();
    #holding: number[] = [];
    constructor(readonly callbacks: VideoDecoderInit) {
      super();
    }
    configure() {
      this.state = "configured";
    }
    decode(chunk: EncodedVideoChunk) {
      this.decodeQueueSize++;
      sent.push(performance.now());
      started.resolve();
      this.#pending = this.#pending.then(async () => {
        await Bun.sleep(2);
        if (this.state === "closed") return;
        this.decodeQueueSize--;
        decoded.push(frameOf(chunk.timestamp));
        this.#holding.push(chunk.timestamp);
        this.dispatchEvent(new Event("dequeue"));
        while (this.#holding.length > held) this.#emit();
      });
    }
    #emit() {
      const timestamp = Math.min(...this.#holding);
      this.#holding.splice(this.#holding.indexOf(timestamp), 1);
      this.callbacks.output(new Frame(timestamp) as unknown as VideoFrame);
    }
    async flush() {
      await this.#pending;
      while (this.#holding.length) this.#emit();
    }
    close() {
      this.state = "closed";
    }
  }
  class Chunk {
    readonly timestamp: number;
    constructor({ timestamp }: EncodedVideoChunkInit) {
      this.timestamp = timestamp;
    }
  }
  const native = ["VideoDecoder", "EncodedVideoChunk"].map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, {
    VideoDecoder: Decoder,
    EncodedVideoChunk: Chunk,
  });
  return {
    decoded,
    sent,
    started: started.promise,
    restore() {
      for (const [name, descriptor] of native)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    },
  };
}

/**
 * A track of `count` frames at 60 fps with a keyframe every `gop`. With `reordered`, each P-frame
 * is stored before the two B-frames shown ahead of it, as cameras do: shown I B B P, stored I P B B.
 */
function track(count: number, gop: number, reordered = false) {
  const stored = Array.from({ length: count }, (_, index) => {
    const at = index % gop;
    if (!reordered || at === 0) return index;
    const group = Math.floor((at - 1) / 3) * 3;
    if (group + 3 >= gop || index - at + group + 3 >= count) return index;
    return index - at + group + [3, 1, 2][(at - 1) % 3]!;
  });
  const shown = Array.from(stored.keys()).sort(
    (a, b) => stored[a]! - stored[b]!,
  );
  const value: VideoTrack = {
    width: 16,
    height: 16,
    rotation: 0,
    codec: "test",
    description: new Uint8Array(),
    colour: null,
    samples: stored.map((time) => ({
      offset: time,
      size: 1,
      time: time / RATE,
      key: time % gop === 0,
    })),
    shown,
  };
  return SourceDecoder.forTrack(
    value,
    async () => new Uint8Array(1),
    count,
    {},
  );
}

const until = async (done: () => boolean) => {
  while (!done()) await Bun.sleep(1);
};

test("a picture request runs before the rest of an already-running lookahead", async () => {
  const codecs = fakeCodecs();
  const decoder = track(90, 1)();
  try {
    decoder.prefetch(0, 12);
    await codecs.started;
    const frame = await decoder.frame(50);
    try {
      expect(frame.timestamp).toBe(833333);
      expect(codecs.decoded.slice(0, codecs.decoded.indexOf(50))).toEqual([
        0, 1, 2, 3,
      ]);
    } finally {
      frame.close();
    }
  } finally {
    decoder.close();
    codecs.restore();
  }
});

test("an earlier picture is drawn as a walk to a later one passes it", async () => {
  const codecs = fakeCodecs();
  const decoder = track(90, 90)();
  try {
    const later = decoder.frame(80);
    await codecs.started;
    (await decoder.frame(20)).close();
    expect(codecs.decoded).not.toContain(80);
    (await later).close();
    expect(codecs.decoded.filter((frame) => frame === 20)).toHaveLength(1);
  } finally {
    decoder.close();
    codecs.restore();
  }
});

test("playback that overtakes lookahead does not rewind to finish it", async () => {
  const codecs = fakeCodecs();
  const decoder = track(120, 120)();
  try {
    decoder.prefetch(1, 8);
    await codecs.started;
    (await decoder.frame(50)).close();
    await until(() => !decoder.busy);
    (await decoder.frame(51)).close();
    expect(codecs.decoded.filter((frame) => frame === 0)).toHaveLength(1);
  } finally {
    decoder.close();
    codecs.restore();
  }
});

test("the frame after a parked one decodes on from it, not again from the keyframe", async () => {
  const codecs = fakeCodecs(3);
  const decoder = track(90, 30)();
  try {
    (await decoder.frame(20)).close();
    (await decoder.frame(21)).close();
    expect(codecs.decoded.filter((frame) => frame === 0)).toHaveLength(1);
  } finally {
    decoder.close();
    codecs.restore();
  }
});

test("a lane preparing another opening leaves the drawn lane its next frames", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 16;
  const create = track(90, 30);
  const drawn = create();
  const spare = create();
  try {
    (await drawn.frame(10)).close();
    drawn.prefetch(11, 13);
    await until(() => drawn.has(13));
    // Long GOPs make the spare lane pass through many frames on its way to the opening.
    spare.prefetch(58, 60);
    await until(() => spare.has(60));
    expect([11, 12, 13].filter((frame) => drawn.has(frame))).toEqual([
      11, 12, 13,
    ]);
  } finally {
    drawn.close();
    spare.close();
    frameBudget.limit = limit;
    codecs.restore();
  }
});

test("a clip's prepared opening outlasts the frames playback has already shown", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 16;
  const create = track(90, 30);
  const playing = create();
  const spare = create();
  try {
    // Playback draws each frame and reads on ahead of it, as the pipeline does.
    const play = async (from: number, to: number) => {
      for (let frame = from; frame < to; frame++) {
        (await playing.frame(frame)).close();
        playing.prefetch(frame + 1, frame + 4);
      }
    };
    await play(30, 50);
    spare.prefetch(0, 5);
    await until(() => spare.has(5));
    await play(50, 60);
    expect([0, 1, 2, 3, 4, 5].filter((frame) => spare.has(frame))).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
  } finally {
    playing.close();
    spare.close();
    frameBudget.limit = limit;
    codecs.restore();
  }
});

test("a parked lane keeps its next frames however long another lane takes to walk a GOP", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 16;
  const create = track(90, 30);
  const drawn = create();
  const spare = create();
  try {
    (await drawn.frame(10)).close();
    drawn.prefetch(11, 13);
    await until(() => drawn.has(13));
    // Nothing is drawn while the playhead rests, however long that is.
    await Bun.sleep(1100);
    spare.prefetch(58, 60);
    await until(() => spare.has(60));
    expect([11, 12, 13].filter((frame) => drawn.has(frame))).toEqual([
      11, 12, 13,
    ]);
  } finally {
    drawn.close();
    spare.close();
    frameBudget.limit = limit;
    codecs.restore();
  }
});

test("a source no draw uses gives up its frames before the playing lane's lookahead", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 11;
  const create = track(90, 30);
  const passed = create();
  const playing = create();
  try {
    // A clip already played past: its decoder stays open, holding the frames around its end.
    for (let frame = 0; frame < 12; frame++) {
      nextDraw();
      (await passed.frame(frame)).close();
    }
    for (let frame = 30; frame < 40; frame++) {
      nextDraw();
      (await playing.frame(frame)).close();
      playing.prefetch(frame + 1, frame + 8);
    }
    await until(() => playing.has(47));
    expect(
      [40, 41, 42, 43, 44, 45, 46, 47].filter((frame) => playing.has(frame)),
    ).toEqual([40, 41, 42, 43, 44, 45, 46, 47]);
  } finally {
    passed.close();
    playing.close();
    frameBudget.limit = limit;
    codecs.restore();
  }
});

test("a lane walking to an opening keeps it while playback draws other lanes", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 18;
  const create = track(700, 700);
  const shown = create();
  const spare = create();
  try {
    for (let frame = 0; frame < 16; frame++) (await shown.frame(frame)).close();
    // Each draw uses the shown lane, and the spare lane preparing the next opening.
    const drawing = setInterval(() => {
      nextDraw();
      void shown.frame(15).then((frame) => frame.close());
      spare.use();
    }, 20);
    const target = 600;
    spare.prefetch(target, target + 2);
    await until(() => codecs.decoded.includes(target + 2));
    clearInterval(drawing);
    await Bun.sleep(20);
    expect(
      [target, target + 1, target + 2].filter((frame) => spare.has(frame)),
    ).toEqual([target, target + 1, target + 2]);
  } finally {
    shown.close();
    spare.close();
    frameBudget.limit = limit;
    codecs.restore();
  }
}, 10000);

test("a clip's last drawn picture outlasts the frames another lane passes through", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 10;
  const create = track(90, 30);
  const paused = create();
  const warming = create();
  try {
    (await paused.frame(10)).close();
    nextDraw();
    nextDraw();
    // Another lane starts from its keyframe, passing through frames nobody will draw.
    (await warming.frame(50)).close();
    expect(paused.has(10)).toBe(true);
  } finally {
    paused.close();
    warming.close();
    frameBudget.limit = limit;
    codecs.restore();
  }
});

test("a scrub decoder decodes only the frame it is asked for", async () => {
  const codecs = fakeCodecs();
  const decoder = track(90, 1)("scrub");
  try {
    (await decoder.frame(10)).close();
    await Bun.sleep(20);
    expect(codecs.decoded).toEqual([10]);
  } finally {
    decoder.close();
    codecs.restore();
  }
});

test("a click on a P-frame feeds past the B-frames shown before it in one go", async () => {
  // Two reordered B-frames and a frame-thread delay of one.
  const codecs = fakeCodecs(3);
  const decoder = track(90, 30, true)();
  try {
    const frame = await decoder.frame(6);
    try {
      expect(frameOf(frame.timestamp)).toBe(6);
    } finally {
      frame.close();
    }
    // A second feed waits for the decoder to drain first: a gap between two sends.
    const gaps = codecs.sent.slice(1).map((at, i) => at - codecs.sent[i]!);
    expect(gaps.filter((gap) => gap > 3)).toEqual([]);
  } finally {
    decoder.close();
    codecs.restore();
  }
});

test("a lane walking a GOP to an opening is busy until the walk is done", async () => {
  const codecs = fakeCodecs();
  const lane = track(90, 90)();
  try {
    expect(lane.busy).toBe(false);
    lane.prefetch(60, 62);
    // A click routed here would wait behind the whole walk from the keyframe.
    expect(lane.busy).toBe(true);
    await until(() => !lane.busy);
    expect(codecs.decoded).toContain(62);
  } finally {
    lane.close();
    codecs.restore();
  }
});
