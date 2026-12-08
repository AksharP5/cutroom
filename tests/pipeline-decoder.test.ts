import { expect, test } from "bun:test";
import { SourceDecoder, frameBudget } from "../src/client/pipeline/decoder";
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
 * A stand-in for WebCodecs' decoder. With `held` above zero it behaves like frame threading:
 * a frame comes out only once that many later samples were sent, or on a flush.
 */
function fakeCodecs(held = 0) {
  const decoded: number[] = [];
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
      const timestamp = this.#holding.shift()!;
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
    started: started.promise,
    restore() {
      for (const [name, descriptor] of native)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
    },
  };
}

/** A track of `count` frames at 60 fps with a keyframe every `gop`, in presentation order. */
function track(count: number, gop: number) {
  const shown = Array.from({ length: count }, (_, index) => index);
  const value: VideoTrack = {
    width: 16,
    height: 16,
    rotation: 0,
    codec: "test",
    description: new Uint8Array(),
    colour: null,
    samples: shown.map((offset) => ({
      offset,
      size: 1,
      time: offset / RATE,
      key: offset % gop === 0,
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
    const frame = await decoder.frame(50, true);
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
        (await playing.frame(frame, true)).close();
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

test("a source not asked for lately gives up its frames before the playing lane's lookahead", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 11;
  const create = track(90, 30);
  const passed = create();
  const playing = create();
  try {
    // A clip already played past: its decoder stays open, holding the frames around its end.
    for (let frame = 0; frame < 12; frame++)
      (await passed.frame(frame, true)).close();
    await Bun.sleep(1100);
    for (let frame = 30; frame < 40; frame++) {
      (await playing.frame(frame, true)).close();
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

test("a lane still walking to its frame after a second keeps that frame", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 18;
  const create = track(700, 700);
  const shown = create();
  const spare = create();
  try {
    for (let frame = 0; frame < 16; frame++)
      (await shown.frame(frame, true)).close();
    // The viewer keeps drawing the shown lane while the spare walks a long GOP.
    const drawing = setInterval(
      () => void shown.frame(15).then((frame) => frame.close()),
      50,
    );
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

test("a paused clip's picture outlasts the frames another lane passes through", async () => {
  const codecs = fakeCodecs();
  const limit = frameBudget.limit;
  frameBudget.limit = 128 * 10;
  const create = track(90, 30);
  const paused = create();
  const warming = create();
  try {
    (await paused.frame(10)).close();
    await Bun.sleep(1100);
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
