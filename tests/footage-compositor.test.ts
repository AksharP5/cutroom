import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { browserExecutable } from "../src/server/hyperframes/render";
import type * as Compositor from "../src/client/pipeline/compositor";

test.skipIf(!browserExecutable() || !Bun.which("node"))(
  "a failed matte copy leaves the picture buffer with its current draw until the copy settles",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [
        fileURLToPath(
          new URL("../src/client/pipeline/compositor.ts", import.meta.url),
        ),
      ],
      target: "browser",
    });
    expect(bundle.success, bundle.logs.join("\n")).toBe(true);
    const url =
      "data:text/javascript;base64," +
      Buffer.from(await bundle.outputs[0]!.arrayBuffer()).toString("base64");
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      const result = await page.evaluate(async (url) => {
        const { createCompositor }: typeof Compositor = await import(url);
        const canvas = document.createElement("canvas");
        document.body.append(canvas);
        const compositor = createCompositor(canvas);
        const size = { width: 32, height: 32 };
        const picture = new VideoFrame(
          new Uint8Array(32 * 32 * 1.5).fill(128),
          {
            format: "I420",
            codedWidth: 32,
            codedHeight: 32,
            timestamp: 0,
            colorSpace: {
              primaries: "bt709",
              transfer: "bt709",
              matrix: "bt709",
              fullRange: false,
            },
          },
        );
        const matte = picture.clone();
        const copyStarted = Promise.withResolvers<void>();
        const releaseCopy = Promise.withResolvers<void>();
        const copy = picture.copyTo.bind(picture);
        let held: AllowSharedBufferSource | undefined;
        let copies = 0;
        let reusedBuffer = false;
        picture.copyTo = async (destination, options) => {
          if (++copies === 1) {
            held = destination;
            copyStarted.resolve();
            await releaseCopy.promise;
            held = undefined;
          } else {
            reusedBuffer = destination === held;
          }
          return copy(destination, options);
        };
        matte.copyTo = () => Promise.reject(new Error("Matte copy failed"));
        const layer: Compositor.Layer = {
          frame: picture,
          intrinsic: size,
          turn: 0,
          fit: "fill",
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotation: 0,
          crop: { top: 0, right: 0, bottom: 0, left: 0 },
          zoom: null,
          opacity: 1,
          brightness: 1,
          grade: null,
          matte: { frame: matte, shrink: 0, soften: 0, show: false },
        };
        try {
          const error = compositor
            .draw([layer], null, size.width, size.height)
            .then(
              () => "",
              (error: Error) => error.message,
            );
          // Start the next draw as soon as the first releases its buffers.
          const next = error.then(() =>
            compositor.draw(
              [{ ...layer, matte: null }],
              null,
              size.width,
              size.height,
            ),
          );
          await copyStarted.promise;
          // Drain queued rejections while the picture copy still owns its destination.
          await new Promise<void>((done) => setTimeout(done, 0));
          releaseCopy.resolve();
          await next;
          return { reusedBuffer, copies, error: await error };
        } finally {
          picture.close();
          matte.close();
          compositor.dispose();
        }
      }, url);
      expect(result).toEqual({
        reusedBuffer: false,
        copies: 2,
        error: "Matte copy failed",
      });
    } finally {
      await browser.close();
    }
  },
  20_000,
);

test.skipIf(!browserExecutable() || !Bun.which("node"))(
  "pictures that meet share each edge pixel whole, while an exposed crop edge keeps partial coverage",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [
        fileURLToPath(
          new URL("../src/client/pipeline/compositor.ts", import.meta.url),
        ),
      ],
      target: "browser",
    });
    expect(bundle.success, bundle.logs.join("\n")).toBe(true);
    const url =
      "data:text/javascript;base64," +
      Buffer.from(await bundle.outputs[0]!.arrayBuffer()).toString("base64");
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      const result = await page.evaluate(async (url) => {
        const { createCompositor }: typeof Compositor = await import(url);
        // Fit: 640 x 360 shown at 821 x 462, so the Side join falls inside a screen pixel.
        const stage = document.createElement("div");
        stage.style.cssText = "width: 821px; height: 462px";
        const canvas = document.createElement("canvas");
        stage.append(canvas);
        document.body.style.margin = "0";
        document.body.append(stage);
        const compositor = createCompositor(canvas);
        const frame = (luma: (x: number) => number) => {
          const data = new Uint8Array(640 * 360 * 1.5).fill(128);
          for (let at = 0; at < 640 * 360; at++) data[at] = luma(at % 640);
          return new VideoFrame(data, {
            format: "I420",
            codedWidth: 640,
            codedHeight: 360,
            timestamp: 0,
            colorSpace: {
              primaries: "bt709",
              transfer: "bt709",
              matrix: "bt709",
              fullRange: true,
            },
          });
        };
        const screen = frame(() => 200);
        // Bright columns lie wholly outside the Camera's crop and must never show.
        const camera = frame((x) => (x < 213 || x >= 427 ? 255 : 60));
        const base = {
          intrinsic: { width: 640, height: 360 },
          turn: 0,
          fit: "contain",
          y: 0,
          rotation: 0,
          zoom: null,
          brightness: 1,
          grade: null,
          matte: null,
        } as const;
        const read = async (cameraOpacity: number) => {
          await compositor.draw(
            [
              {
                ...base,
                frame: screen,
                x: -106.67,
                scaleX: 0.6667,
                scaleY: 0.6667,
                crop: { top: 0, right: 0, bottom: 0, left: 0 },
                opacity: 1,
              },
              {
                ...base,
                frame: camera,
                x: 213.33,
                scaleX: 1,
                scaleY: 1,
                crop: { top: 0, right: 213.33, bottom: 0, left: 213.34 },
                opacity: cameraOpacity,
              },
            ],
            "#000000",
            640,
            360,
          );
          const copy = document.createElement("canvas");
          [copy.width, copy.height] = [canvas.width, canvas.height];
          const context = copy.getContext("2d")!;
          context.drawImage(canvas, 0, 0);
          const red = (x: number, y: number) =>
            context.getImageData(x, y, 1, 1).data[0]!;
          // The join's screen column, a row beside the Screen and a row above it.
          const join = Math.floor((426.67 * canvas.width) / 640);
          const beside = Math.round(canvas.height / 2);
          const above = Math.round(canvas.height / 12);
          let brightest = 0;
          const pixels = context.getImageData(0, 0, copy.width, above + 1).data;
          for (let at = 0; at < pixels.length; at += 4)
            brightest = Math.max(brightest, pixels[at]!);
          return {
            size: [canvas.width, canvas.height],
            beside: [join - 1, join, join + 1].map((x) => red(x, beside)),
            above: red(join, above),
            brightest,
          };
        };
        try {
          return { opaque: await read(1), half: await read(0.5) };
        } finally {
          screen.close();
          camera.close();
          compositor.dispose();
        }
      }, url);
      expect(result.opaque.size).toEqual([821, 462]);
      for (const { beside, above, brightest } of [result.opaque, result.half]) {
        const [screenSide, join, cameraSide] = beside as [
          number,
          number,
          number,
        ];
        expect([screenSide, cameraSide]).toContain(join);
        expect(above).toBeGreaterThan(0);
        expect(above).toBeLessThan(cameraSide);
        expect(brightest).toBeLessThanOrEqual(cameraSide);
      }
    } finally {
      await browser.close();
    }
  },
  20_000,
);
