import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSchema } from "../src/shared/project";
import { expect, test } from "./fixtures";
import { seekFrame } from "./position-helpers";

test("a jump into a scene shows it at the playhead when a scene loads its own GSAP", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Scene jumps", width: 640, height: 360, duration: 12 },
      })
    ).json(),
  );
  const scenes = join(project.path, "scenes");
  await mkdir(scenes, { recursive: true });
  execFileSync("ffmpeg", [
    ...["-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono"],
    ...["-t", "2", join(scenes, "quiet.wav")],
  ]);
  const scene = (id: string, gsap: string, sound = "") =>
    writeFile(
      join(scenes, `${id}.html`),
      `<template><div data-composition-id="${id}" data-width="640" data-height="360" data-duration="2">
        <div class="box" style="width:40px;height:40px;background:lime"></div>${sound}${gsap}
        <script>window.__timelines["${id}"] = gsap.timeline({ paused: true }).fromTo('[data-composition-id="${id}"] .box', { x: 0 }, { x: 400, duration: 2, ease: "none" });</script>
      </div></template>`,
    );
  const ownGsap = '<script src="../assets/vendor/gsap.min.js"></script>';
  await scene("plain", "");
  await scene("first", ownGsap);
  await scene(
    "late",
    ownGsap,
    '<audio id="quiet" class="clip" src="quiet.wav" data-start="0" data-duration="2" data-track-index="0"></audio>',
  );
  const mount = (id: string, track: number, start: number, duration: number) =>
    `<div id="${id}-clip" class="clip" data-composition-id="${id}" data-composition-src="scenes/${id}.html" data-start="${start}" data-duration="${duration}" data-track-index="${track}"></div>`;
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="12">
      ${mount("plain", 1, 0, 12)}${mount("first", 0, 2, 2)}${mount("late", 0, 8, 2)}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  await expect(page.locator(".edit-stage")).toHaveAttribute(
    "data-preview-ready",
  );
  const preview = page.frameLocator("iframe[data-live]");
  // The runtime measures the film again 100 ms after any sound or video has loaded.
  const soundLoads = async () => {
    await preview
      .locator("#quiet")
      .evaluate((sound) => sound.dispatchEvent(new Event("loadedmetadata")));
    await page.waitForTimeout(400);
  };
  await seekFrame(page, 255);
  await soundLoads();
  await seekFrame(page, 270);
  await soundLoads();
  expect(
    await preview
      .locator("#late-clip .box")
      .evaluate((box) => new DOMMatrix(getComputedStyle(box).transform).m41),
  ).toBeCloseTo(200, 0);
});

test("a scene without a size measures the film's size in its script, wherever it starts", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Measuring", width: 640, height: 360, duration: 20 },
      })
    ).json(),
  );
  const starts = [0, 12, 4];
  for (const start of starts)
    await writeFile(
      join(project.path, `at${start}.html`),
      `<template><div id="root" data-composition-id="at${start}" data-duration="2"><style>#root { position: absolute; inset: 0; } .box { position: absolute; inset: 0; }</style><div class="box"></div><script>{ const box = document.querySelector('[data-composition-id="at${start}"] .box'); box.textContent = box.offsetWidth + "x" + box.offsetHeight; }</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="20">
      ${starts.map((start) => `<div id="clip${start}" class="clip" data-composition-id="at${start}" data-composition-src="at${start}.html" data-start="${start}" data-duration="2" data-track-index="0" style="scale: 0.5"></div>`).join("")}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  for (const start of starts) {
    await seekFrame(page, start * 30 + 15);
    await expect(frame.locator(`#clip${start} .box`)).toHaveText("640x360");
  }
});

test("text a scene animates starts as written, whichever side the playhead jumps in from", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Changing text", width: 640, height: 360, duration: 60 },
      })
    ).json(),
  );
  const starts = [20, 40];
  for (const start of starts)
    await writeFile(
      join(project.path, `at${start}.html`),
      `<template><div data-composition-id="at${start}" data-width="640" data-height="360" data-duration="2"><b>Follow</b><i>50</i><script>window.__timelines = window.__timelines || {}; window.__timelines.at${start} = gsap.timeline({ paused: true }).to("i", { innerText: 100, snap: "innerText", duration: 1, ease: "none" }, 0).set("b", { innerText: "Following" }, 1);</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="60">
      ${starts.map((start) => `<div id="clip${start}" class="clip" data-composition-id="at${start}" data-composition-src="at${start}.html" data-start="${start}" data-duration="2" data-width="640" data-height="360" data-track-index="0"></div>`).join("")}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  for (const start of [40, 20]) {
    await seekFrame(page, start * 30 + 15);
    const scene = frame.locator(`#clip${start}`);
    await expect(scene).toBeVisible();
    await expect(scene.locator("i")).toHaveText("75");
    await expect(scene.locator("b")).toHaveText("Follow");
  }
});

test("a scene that counts frames from its own time shows each frame's number, wherever it starts", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Counting", width: 640, height: 360, duration: 5 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "counter.html"),
    `<template><div data-composition-id="counter" data-width="640" data-height="360" data-duration="4"><b>?</b><script>const tl = gsap.timeline({ paused: true, onUpdate() { document.querySelector("b").textContent = Math.floor(tl.time() * 30); } }).to({}, { duration: 4 }); window.__timelines = window.__timelines || {}; window.__timelines.counter = tl;</script></div></template>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="5"><div id="clip" class="clip" data-composition-id="counter" data-composition-src="counter.html" data-start="0.666667" data-duration="4" data-width="640" data-height="360" data-track-index="0"></div></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const count = page.frameLocator("iframe[data-live]").locator("#clip b");
  for (const frame of [1, 2, 3, 70, 69, 68]) {
    await seekFrame(page, 20 + frame);
    await expect(count).toHaveText(String(frame));
  }
});

test("random placements are the same after a reload, a jump and in the export", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Random places", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "dots.html"),
    `<template><style>i{position:absolute;left:0;width:20px;height:40px;background:#fff}</style><div data-composition-id="dots" data-width="640" data-height="360" data-duration="4"><i id="loaded" style="top:0"></i><i id="tweened" style="top:100px"></i><i id="updated" style="top:200px"></i><script>document.querySelector("#loaded").style.left = Math.random() * 600 + "px";
    window.__timelines = window.__timelines || {};
    window.__timelines.dots = gsap.timeline({ paused: true }).to("#tweened", { x: "random(200, 600)", duration: 1 }).to({}, { duration: 4, onUpdate() { document.querySelector("#updated").style.left = Math.random() * 600 + "px"; } }, 0);</script></div></template>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#000}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="4"><div id="clip" class="clip" data-composition-id="dots" data-composition-src="dots.html" data-start="0" data-duration="4" data-width="640" data-height="360" data-track-index="0"></div></main></body></html>`,
  );
  const places = () =>
    page
      .frameLocator("iframe[data-live]")
      .locator("#clip i")
      .evaluateAll((dots) =>
        dots.map((dot) => Math.round(dot.getBoundingClientRect().left)),
      );
  await page.goto(`/#project/${project.id}`);
  for (const frame of [20, 40, 60]) await seekFrame(page, frame);
  const played = await places();
  await page.reload();
  await seekFrame(page, 60);
  expect(await places()).toEqual(played);

  const started = await request.post(`/api/projects/${project.id}/export`, {
    data: {
      format: "mp4",
      quality: "high",
      range: { start: 60, end: 61 },
      directory: project.path,
      filename: "dots.mp4",
    },
  });
  expect(started.ok(), await started.text()).toBe(true);
  const { jobId } = await started.json();
  await request.get(`/api/render/${jobId}/progress`);
  const gray = execFileSync("ffmpeg", [
    ...["-v", "error", "-i", join(project.path, "dots.mp4")],
    ...["-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"],
  ]);
  const exported = [20, 120, 220].map((row) =>
    gray.subarray(row * 640, (row + 1) * 640).findIndex((light) => light > 128),
  );
  for (const [index, left] of played.entries())
    expect(Math.abs(exported[index]! - left)).toBeLessThanOrEqual(2);
});

test("a fade starts from the written opacity in the opening scene and in one the playhead returns to", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Starting opacity",
          width: 640,
          height: 360,
          duration: 60,
        },
      })
    ).json(),
  );
  const starts = [0, 20, 40];
  for (const start of starts)
    await writeFile(
      join(project.path, `at${start}.html`),
      `<template><div data-composition-id="at${start}" data-width="640" data-height="360" data-duration="2"><b>Fades</b><i>Leaves</i><script>window.__timelines = window.__timelines || {}; window.__timelines.at${start} = gsap.timeline({ paused: true }).to("b", { autoAlpha: 0.5, duration: 1, ease: "none" }, 0).to("i", { visibility: "hidden", duration: 0.1 }, 1.5);</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="60">
      ${starts.map((start) => `<div id="clip${start}" class="clip" data-composition-id="at${start}" data-composition-src="at${start}.html" data-start="${start}" data-duration="2" data-width="640" data-height="360" data-track-index="0"></div>`).join("")}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  for (const start of [0, 40, 20, 0]) {
    await seekFrame(page, start * 30 + 15);
    const scene = frame.locator(`#clip${start}`);
    await expect(scene.locator("b")).toHaveCSS("opacity", "0.75");
    await expect(scene.locator("i")).toBeVisible();
  }
});

test("a canvas ready after the playhead stops is drawn at the playhead, in its scene's time", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Late canvas", width: 640, height: 360, duration: 5 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "canvas.html"),
    `<template><div data-composition-id="canvas" data-width="640" data-height="360" data-duration="4"><b>setting up</b><script>window.addEventListener("textures-loaded", () => window.addEventListener("hf-seek", (event) => { document.querySelector("b").textContent = event.detail.time.toFixed(2); }));</script></div></template>`,
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="5"><div id="clip" class="clip" data-composition-id="canvas" data-composition-src="canvas.html" data-start="1" data-duration="4" data-width="640" data-height="360" data-track-index="0"></div></main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const label = page.frameLocator("iframe[data-live]").locator("#clip b");
  await seekFrame(page, 75);
  await expect(label).toHaveText("setting up");
  await label.evaluate(() =>
    window.dispatchEvent(new Event("textures-loaded")),
  );
  await expect(label).toHaveText("1.50");
});

test("a scene whose GPU is ready after the playhead stops is drawn at the playhead", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Late GPU", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await page.addInitScript(() => {
    if (window === window.top) return;
    const adapter = {
      requestDevice: () =>
        new Promise((resolve) =>
          window.addEventListener("gpu-ready", () => resolve({})),
        ),
    };
    Object.defineProperty(navigator, "gpu", {
      value: { requestAdapter: async () => adapter },
    });
  });
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="4"><b>setting up</b></main><script>
      let ready = false;
      const draw = (time) => { if (ready) document.querySelector("b").textContent = time.toFixed(2); };
      const timeline = gsap.timeline({ paused: true });
      timeline.to({}, { duration: 4, onUpdate: () => draw(timeline.time()) });
      window.__timelines = { main: timeline };
      navigator.gpu.requestAdapter().then((adapter) => adapter.requestDevice()).then(() => { ready = true; draw(0); });
    </script></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const label = page.frameLocator("iframe").locator("b");
  await expect(label).toHaveText("setting up");
  await label.evaluate(() => {
    (
      window as unknown as { __player: { renderSeek(time: number): void } }
    ).__player.renderSeek(2.5);
    window.dispatchEvent(new Event("gpu-ready"));
  });
  await expect(label).toHaveText("2.50");
});

test("overlapping moves put an element where playing does, whichever way the playhead jumps", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: {
          name: "Overlapping moves",
          width: 640,
          height: 360,
          duration: 60,
        },
      })
    ).json(),
  );
  const starts = [0, 40];
  for (const start of starts)
    await writeFile(
      join(project.path, `at${start}.html`),
      `<template><div data-composition-id="at${start}" data-width="640" data-height="360" data-duration="3"><b style="position: absolute">Moves</b><script>window.__timelines = window.__timelines || {}; window.__timelines.at${start} = gsap.timeline({ paused: true }).to("b", { x: 300, duration: 3, ease: "none" }, 0).to("b", { x: 500, duration: 1, ease: "none" }, 1);</script></div></template>`,
    );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-no-timeline data-fps="30" data-width="640" data-height="360" data-duration="60">
      ${starts.map((start) => `<div id="clip${start}" class="clip" data-composition-id="at${start}" data-composition-src="at${start}.html" data-start="${start}" data-duration="3" data-width="640" data-height="360" data-track-index="0"></div>`).join("")}
    </main></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  for (const at of [1.5, 2.5, 1.5, 41.5, 1.5]) {
    await seekFrame(page, at * 30);
    const moving = frame.locator(at > 40 ? "#clip40 b" : "#clip0 b");
    await expect
      .poll(() =>
        moving.evaluate(
          (box) => new DOMMatrix(getComputedStyle(box).transform).m41,
        ),
      )
      .toBeCloseTo(at === 2.5 ? 500 : 300, 0);
  }
});

test("staggered moves that overlap land where playing puts them, in a film that looks for volume changes", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Staggered", width: 640, height: 360, duration: 5 },
      })
    ).json(),
  );
  const script = (setter: string) =>
    `window.__timelines = window.__timelines || {}; window.__timelines.main = gsap.timeline({ paused: true }).to("b", { x: 300, duration: 3, ease: "none", stagger: 1 }, 0).to("b", { x: 500, duration: 1, ease: "none", stagger: 1 }, 1)${setter};`;
  const film = (setter: string) =>
    `<!doctype html><html><head><style>html,body{margin:0;background:#fff}b{position:absolute}</style><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="5"><b>One</b><b style="top:50px">Two</b></main><script>${script(setter)}</script></body></html>`;
  const box = page.frameLocator("iframe[data-live]").locator("b").nth(1);
  for (const setter of [
    "",
    '.to({ get level() { return 0; }, set level(value) { document.querySelector("main").dataset.level = value; } }, { level: 1, duration: 4 }, 0)',
  ]) {
    await writeFile(join(project.path, "index.html"), film(setter));
    await page.goto("/");
    await page.goto(`/#project/${project.id}`);
    await seekFrame(page, 75);
    await expect
      .poll(() =>
        box.evaluate(
          (element) => new DOMMatrix(getComputedStyle(element).transform).m41,
        ),
      )
      .toBeCloseTo(300, 0);
  }
});

test("a jump draws from onUpdate what playing up to that frame would have drawn", async ({
  page,
  request,
}) => {
  const project = ProjectSchema.parse(
    await (
      await request.post("/api/cutroom/projects", {
        data: { name: "Drawn on update", width: 640, height: 360, duration: 4 },
      })
    ).json(),
  );
  await writeFile(
    join(project.path, "index.html"),
    `<!doctype html><html><head><script src="assets/vendor/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-fps="30" data-width="640" data-height="360" data-duration="4"><b class="clip" data-start="0" data-duration="4">?</b><i class="clip" data-start="0" data-duration="4">passed</i></main><script>
      const moved = { frame: 0 };
      window.__timelines = { main: gsap.timeline({ paused: true })
        .to({}, { duration: 4, onUpdate() { document.querySelector("b").textContent = Math.round(moved.frame); } }, 0)
        .to(moved, { frame: 120, duration: 4, ease: "none" }, 0)
        .call(() => document.querySelector("i").append("!"), null, 59.5 / 30) };
    </script></body></html>`,
  );
  await page.goto(`/#project/${project.id}`);
  const frame = page.frameLocator("iframe[data-live]");
  // The drawing tween comes first, so at every frame it draws where the one before left off.
  for (const [at, drawn, passed] of [
    [60, "59", "passed!"],
    [30, "29", "passed"],
    [90, "89", "passed!"],
  ] as const) {
    await seekFrame(page, at);
    await expect(frame.locator("b")).toHaveText(drawn);
    await expect(frame.locator("i")).toHaveText(passed);
  }
});
