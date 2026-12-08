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
