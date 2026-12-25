import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { browserExecutable } from "../src/server/hyperframes/render";
import type * as Compositor from "../src/client/pipeline/compositor";
import { scenePlacement } from "../src/shared/timeline/scene";
import { BLEND_NAMES } from "../src/shared/timeline/elementStyle";
import { MIXED_GREYS } from "./blend-greys";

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
          blend: null,
          mask: null,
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

const layout = (
  frame: { width: number; height: number },
  screen: { width: number; height: number },
  camera: { width: number; height: number },
) => {
  const head = { x: 0.2, y: 0.05, width: 0.3, height: 0.5 };
  const place = (role: "screen" | "camera", size: typeof screen) => {
    const { x, y, scaleX, scaleY, crop } = scenePlacement(
      "side",
      role,
      head,
      size,
      frame,
    );
    return {
      intrinsic: size,
      x: x ?? 0,
      y: y ?? 0,
      scaleX: scaleX ?? 1,
      scaleY: scaleY ?? 1,
      crop: crop ?? { top: 0, right: 0, bottom: 0, left: 0 },
    };
  };
  return {
    frame,
    screen: place("screen", screen),
    camera: place("camera", camera),
  };
};

test.skipIf(!browserExecutable() || !Bun.which("node"))(
  "Side by side shares its join pixels whole, keeps real gaps and exposed edges partial, and never shows what a crop hides",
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
    const studio = layout(
      { width: 640, height: 360 },
      { width: 640, height: 360 },
      { width: 640, height: 360 },
    );
    // A 16:10 laptop recording, whose rounded scale stops the screen a few hundredths of a pixel
    // short of the camera.
    const laptop = layout(
      { width: 1920, height: 1080 },
      { width: 2560, height: 1600 },
      { width: 3840, height: 2160 },
    );
    const cases = [
      ...[821, 1280].flatMap((stage) =>
        [studio, laptop].flatMap((side) =>
          [1, 0.5].map((opacity) => ({ side, stage, opacity, shift: 0 })),
        ),
      ),
      // A pixel centre inside the laptop's rounding gap, at one composition pixel per screen pixel.
      { side: laptop, stage: 1920, opacity: 1, shift: 0.52 },
    ];
    const { default: puppeteer } = await import("puppeteer-core");
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio", "--enable-unsafe-swiftshader"],
    });
    try {
      const page = await browser.newPage();
      const results = await page.evaluate(
        async (url, cases, studio) => {
          const { createCompositor }: typeof Compositor = await import(url);
          document.body.style.margin = "0";
          const frame = (
            width: number,
            height: number,
            luma: (x: number) => number,
          ) => {
            const data = new Uint8Array(width * height * 1.5).fill(128);
            for (let at = 0; at < width * height; at++)
              data[at] = luma(at % width);
            return new VideoFrame(data, {
              format: "I420",
              codedWidth: width,
              codedHeight: height,
              timestamp: 0,
              colorSpace: {
                primaries: "bt709",
                transfer: "bt709",
                matrix: "bt709",
                fullRange: true,
              },
            });
          };
          const draw = async (
            { side, stage, opacity, shift }: (typeof cases)[number],
            gap = 0,
          ) => {
            const { width, height } = side.frame;
            const box = document.createElement("div");
            box.style.cssText = `width: ${stage}px; height: ${Math.round((stage * height) / width)}px`;
            const canvas = document.createElement("canvas");
            box.append(canvas);
            document.body.replaceChildren(box);
            const compositor = createCompositor(canvas);
            const screen = frame(640, 400, () => 200);
            // Bright texels lie wholly outside the camera's crop and must never show.
            const [first, last] = [
              side.camera.crop.left,
              width - side.camera.crop.right,
            ].map((x) => (x * 640) / width);
            const camera = frame(640, 360, (x) =>
              x + 1 <= first! || x >= last! ? 255 : 60,
            );
            const base = {
              turn: 0,
              fit: "contain",
              rotation: 0,
              zoom: null,
              brightness: 1,
              grade: null,
              matte: null,
              blend: null,
              mask: null,
            } as const;
            try {
              await compositor.draw(
                [
                  {
                    ...base,
                    ...side.screen,
                    frame: screen,
                    x: side.screen.x + shift,
                    opacity: 1,
                  },
                  {
                    ...base,
                    ...side.camera,
                    frame: camera,
                    x: side.camera.x + shift + gap,
                    opacity,
                  },
                ],
                "#000000",
                width,
                height,
              );
              const copy = document.createElement("canvas");
              [copy.width, copy.height] = [canvas.width, canvas.height];
              const context = copy.getContext("2d")!;
              context.drawImage(canvas, 0, 0);
              const scale = canvas.width / width;
              const edge =
                width / 2 +
                side.screen.x +
                shift +
                side.screen.scaleX *
                  ((width +
                    (side.screen.intrinsic.width * height) /
                      side.screen.intrinsic.height) /
                    2 -
                    width / 2);
              const join = Math.floor(edge * scale);
              const row = Math.round(canvas.height / 2);
              const above = Math.round(canvas.height / 24);
              const red = (x: number, y: number) =>
                context.getImageData(x, y, 1, 1).data[0]!;
              let brightest = 0;
              const top = context.getImageData(
                0,
                0,
                copy.width,
                above + 1,
              ).data;
              for (let at = 0; at < top.length; at += 4)
                brightest = Math.max(brightest, top[at]!);
              return {
                beside: [join - 1, join, join + 1].map((x) => red(x, row)),
                above: red(join, above),
                brightest,
              };
            } finally {
              screen.close();
              camera.close();
              compositor.dispose();
            }
          };
          const joins = [];
          for (const each of cases) joins.push(await draw(each));
          // A deliberate 0.4 px gap stays a gap.
          const gap = await draw(
            { side: studio, stage: 821, opacity: 1, shift: 0 },
            0.4,
          );
          return { joins, gap };
        },
        url,
        cases,
        studio,
      );
      for (const [
        index,
        { beside, above, brightest },
      ] of results.joins.entries()) {
        const [screenSide, join, cameraSide] = beside as [
          number,
          number,
          number,
        ];
        expect([screenSide, cameraSide], `case ${index}`).toContain(join);
        expect(brightest, `case ${index}`).toBeLessThanOrEqual(cameraSide);
        if (cases[index]!.shift) continue;
        expect(above, `case ${index}`).toBeGreaterThan(0);
        expect(above, `case ${index}`).toBeLessThan(cameraSide);
      }
      const [screenSide, join, cameraSide] = results.gap.beside as [
        number,
        number,
        number,
      ];
      expect(join).toBeLessThan(Math.min(screenSide, cameraSide));
    } finally {
      await browser.close();
    }
  },
  30_000,
);

test.skipIf(!browserExecutable() || !Bun.which("node"))(
  "a picture meeting two stacked pictures keeps every join pixel, in either stacking order",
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
      const rows = await page.evaluate(async (url) => {
        const { createCompositor }: typeof Compositor = await import(url);
        document.body.style.margin = "0";
        const frame = (luma: number) =>
          new VideoFrame(
            new Uint8Array(640 * 360 * 1.5).fill(128).fill(luma, 0, 640 * 360),
            {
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
            },
          );
        const frames = [frame(200), frame(120), frame(150)] as const;
        const base = {
          intrinsic: { width: 640, height: 360 },
          turn: 0,
          fit: "contain",
          y: 0,
          rotation: 0,
          zoom: null,
          scaleX: 1,
          scaleY: 1,
          brightness: 1,
          grade: null,
          matte: null,
          blend: null,
          mask: null,
          opacity: 1,
        } as const;
        // The left picture ends at 961.2; the right ones start at 959.8 (top) and 961.2 (bottom).
        const left = {
          ...base,
          frame: frames[0],
          x: 1.2,
          crop: { top: 0, right: 960, bottom: 0, left: 0 },
        };
        const top = {
          ...base,
          frame: frames[1],
          x: -0.2,
          crop: { top: 0, right: 0, bottom: 540, left: 960 },
        };
        const bottom = {
          ...base,
          frame: frames[2],
          x: 1.2,
          crop: { top: 540, right: 0, bottom: 0, left: 960 },
        };
        const out = [];
        for (const layers of [
          [left, top, bottom],
          [top, bottom, left],
        ]) {
          const stage = document.createElement("div");
          stage.style.cssText = "width: 1280px; height: 720px";
          const canvas = document.createElement("canvas");
          stage.append(canvas);
          document.body.replaceChildren(stage);
          const compositor = createCompositor(canvas);
          await compositor.draw(layers, "#000000", 1920, 1080);
          const copy = document.createElement("canvas");
          [copy.width, copy.height] = [canvas.width, canvas.height];
          const context = copy.getContext("2d")!;
          context.drawImage(canvas, 0, 0);
          for (const y of [180, 540]) {
            const data = context.getImageData(637, y, 7, 1).data;
            out.push([...data].filter((_, at) => at % 4 === 0));
          }
          compositor.dispose();
        }
        for (const each of frames) each.close();
        return out;
      }, url);
      for (const row of rows) expect(Math.min(...row)).toBeGreaterThan(100);
    } finally {
      await browser.close();
    }
  },
  20_000,
);

test.skipIf(!browserExecutable() || !Bun.which("node"))(
  "each blend mode mixes a picture with the one beneath it, faded by its opacity",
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
      const drawn = await page.evaluate(
        async (url, modes) => {
          const { createCompositor }: typeof Compositor = await import(url);
          const grey = (luma: number) =>
            new VideoFrame(
              new Uint8Array(32 * 32 * 1.5).fill(128).fill(luma, 0, 32 * 32),
              {
                format: "I420",
                codedWidth: 32,
                codedHeight: 32,
                timestamp: 0,
                colorSpace: {
                  primaries: "bt709",
                  transfer: "bt709",
                  matrix: "bt709",
                  fullRange: true,
                },
              },
            );
          const frames = [grey(96), grey(160)] as const;
          const layer: Compositor.Layer = {
            frame: frames[0],
            intrinsic: { width: 32, height: 32 },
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
            blend: null,
            mask: null,
            brightness: 1,
            grade: null,
            matte: null,
          };
          const stage = document.createElement("div");
          stage.style.cssText = "width: 32px; height: 32px";
          const canvas = document.createElement("canvas");
          stage.append(canvas);
          document.body.replaceChildren(stage);
          const compositor = createCompositor(canvas);
          const centre = async (layers: Compositor.Layer[]) => {
            await compositor.draw(layers, "#000000", 32, 32);
            const context = new OffscreenCanvas(1, 1).getContext("2d")!;
            context.drawImage(canvas, 16, 16, 1, 1, 0, 0, 1, 1);
            return context.getImageData(0, 0, 1, 1).data[0]!;
          };
          const out = [];
          for (const blend of modes) {
            const above = { ...layer, frame: frames[1], blend };
            out.push({
              whole: await centre([layer, above]),
              half: await centre([layer, { ...above, opacity: 0.5 }]),
              // The next picture is drawn over the mix as usual.
              under: await centre([layer, above, layer]),
            });
          }
          compositor.dispose();
          for (const frame of frames) frame.close();
          return out;
        },
        url,
        [...BLEND_NAMES],
      );
      for (const [index, mode] of BLEND_NAMES.entries()) {
        const { whole, half, under } = drawn[index]!;
        const mixed = MIXED_GREYS[mode];
        expect(Math.abs(whole - mixed), `${mode}: ${whole}`).toBeLessThan(2);
        // Add clips to white after the fade, not before it.
        const faded = mode === "add" ? 96 + 80 : (96 + mixed) / 2;
        expect(Math.abs(half - faded), `${mode} half: ${half}`).toBeLessThan(2);
        expect(under, mode).toBe(96);
      }
    } finally {
      await browser.close();
    }
  },
  30_000,
);
