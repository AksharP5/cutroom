import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserExecutable } from "../src/server/hyperframes/render";
import { frameCaptureUrl } from "../src/client/review";
import { captureFixture, frameColor } from "./frame-capture-fixture";

/** The colour half a second into a scene placed one second into a two-second film named "main". */
async function colorOfLateScene(
  id: string,
  scene: string,
  { cutFromAnEarlierCopy = false, cutAtItsEnd = false } = {},
) {
  const fixture = await captureFixture();
  try {
    await writeFile(
      join(fixture.project.path, "scene.html"),
      `<!doctype html><html><head><style>
        [data-composition-id="${id}"] { position: relative; width: 320px; height: 240px; }
        .panel { position: absolute; left: 200px; top: 160px; width: 200px; height: 160px; transform: translate(-50%, -50%); background: red; }
      </style></head><body><div data-composition-id="${id}" data-width="320" data-height="240" data-duration="1">
        <div class="panel"></div>
        <script>${scene}</script>
      </div></body></html>`,
    );
    await writeFile(
      join(fixture.project.path, "index.html"),
      `<!doctype html><html><head><script src="gsap.min.js"></script><style>html,body{margin:0;background:#00f}</style></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="${cutAtItsEnd ? 3 : 2}">
        ${cutFromAnEarlierCopy ? `<div id="early" class="clip" data-composition-id="${id}" data-composition-src="scene.html" data-start="0" data-duration="1" data-track-index="0"></div>` : ""}
        <div id="late" class="clip" data-composition-id="${id}" data-composition-src="scene.html" data-start="1" data-duration="1" data-track-index="0"${cutFromAnEarlierCopy ? ' data-playback-start="0.3"' : ""}></div>
        ${cutAtItsEnd ? `<div id="rest" class="clip" data-composition-id="${id}" data-composition-src="scene.html" data-start="2" data-duration="1" data-track-index="0" data-playback-start="1"></div>` : ""}
      </main></body></html>`,
    );
    const frame = await fetch(
      `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
        time: 1.5,
        compositionPath: "index.html",
      })}`,
    );
    expect(frame.status).toBe(200);
    return await frameColor(new Uint8Array(await frame.arrayBuffer()));
  } finally {
    await fixture.close();
  }
}

test.skipIf(!browserExecutable())(
  "a scene keeps the page's GSAP plugins when another scene loads the same GSAP file",
  async () => {
    const fixture = await captureFixture();
    try {
      await writeFile(
        join(fixture.project.path, "other.html"),
        `<template><div data-composition-id="other" data-width="320" data-height="240" data-duration="1"><script src="gsap.min.js"></script><script>window.__timelines["other"] = gsap.timeline({ paused: true }).to({}, { duration: 1 });</script></div></template>`,
      );
      await writeFile(
        join(fixture.project.path, "scene.html"),
        `<template><div data-composition-id="painted" data-width="320" data-height="240" data-duration="1"><div class="panel" style="position:absolute;inset:0;background:red"></div><script>window.__timelines["painted"] = gsap.timeline({ paused: true }).set(".panel", { paint: "lime" }, 0).to({}, { duration: 1 });</script></div></template>`,
      );
      await writeFile(
        join(fixture.project.path, "index.html"),
        `<!doctype html><html><head><script src="gsap.min.js"></script><script>gsap.registerPlugin({ name: "paint", init(target, colour) { this.target = target; this.colour = colour; }, render(_, data) { data.target.style.background = data.colour; } });</script></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="2">
          <div id="other" class="clip" data-composition-id="other" data-composition-src="other.html" data-start="1" data-duration="1" data-track-index="0"></div>
          <div id="painted" class="clip" data-composition-id="painted" data-composition-src="scene.html" data-start="0" data-duration="1" data-track-index="0"></div>
        </main></body></html>`,
      );
      const frame = await fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, { time: 0.5, compositionPath: "index.html" })}`,
      );
      expect(frame.status).toBe(200);
      expect(await frameColor(new Uint8Array(await frame.arrayBuffer()))).toBe(
        "green",
      );
    } finally {
      await fixture.close();
    }
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "the GSAP defaults a scene sets apply to that scene alone",
  async () => {
    const fixture = await captureFixture();
    const scene = (name: string, setup: string) =>
      writeFile(
        join(fixture.project.path, `${name}.html`),
        `<template><div data-composition-id="${name}" data-width="320" data-height="240" data-duration="1"><div class="panel" style="position:absolute;inset:0;background:red"></div><script>${setup}window.__timelines["${name}"] = gsap.timeline({ paused: true }).to(".panel", { duration: 0.1 }).to({}, { duration: 1, backgroundColor: "red" });</script></div></template>`,
      );
    try {
      await Promise.all([
        scene("sets", 'gsap.defaults({ backgroundColor: "blue" });'),
        scene("plain", ""),
        writeFile(
          join(fixture.project.path, "index.html"),
          `<!doctype html><html><head><script src="gsap.min.js"></script></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="2">
            <div id="a" class="clip" data-composition-id="sets" data-composition-src="sets.html" data-start="0" data-duration="1" data-track-index="0"></div>
            <div id="b" class="clip" data-composition-id="plain" data-composition-src="plain.html" data-start="1" data-duration="1" data-track-index="0"></div>
          </main></body></html>`,
        ),
      ]);
      for (const [time, expected] of [
        [0.5, "blue"],
        [1.5, "red"],
      ] as const) {
        const frame = await fetch(
          `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, { time, compositionPath: "index.html" })}`,
        );
        expect(
          await frameColor(new Uint8Array(await frame.arrayBuffer())),
        ).toBe(expected);
      }
    } finally {
      await fixture.close();
    }
  },
  90_000,
);

const fitsItsClip = (outro: number, length: string) => `
  const host = document.querySelector(".panel").closest("[data-composition-id]");
  const length = Number(host.${length});
  window.__timelines["fitted"] = gsap.timeline({ paused: true }).set(".panel", { backgroundColor: "lime" }, 0).set(".panel", { backgroundColor: "blue" }, Math.max(0.01, length - ${outro})).to({}, { duration: 2 }, 0);`;

test.skipIf(!browserExecutable())(
  "the second half of a cut scene that fits its clip ends when the whole scene would",
  async () => {
    expect(
      await colorOfLateScene(
        "fitted",
        fitsItsClip(0.4, 'getAttribute("data-duration")'),
        {
          cutFromAnEarlierCopy: true,
        },
      ),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "the first half of a cut scene that fits its clip plays as it did before the cut",
  async () => {
    expect(
      await colorOfLateScene("fitted", fitsItsClip(1.2, "dataset.duration"), {
        cutAtItsEnd: true,
      }),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "a scene later in the film that builds after a file loads is laid out as if it came first",
  async () => {
    expect(
      await colorOfLateScene(
        "centred",
        `fetch("scene.json").then(() => {
          window.__timelines["centred"] = gsap.timeline({ paused: true }).from(".panel", { scale: 0.9, duration: 0.2 }).set(".panel", { backgroundColor: "lime" }, 0);
          window.__hfForceTimelineRebind?.();
        });`,
      ),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "the clips in a scene waiting for its turn keep the layout its script measures",
  async () => {
    expect(
      await colorOfLateScene(
        "measured",
        `const panel = document.querySelector(".panel");
        const clip = document.createElement("div");
        clip.className = "clip";
        clip.dataset.start = "0";
        clip.dataset.duration = "1";
        panel.replaceWith(clip);
        clip.append(panel);
        window.__timelines["measured"] = gsap.timeline({ paused: true }).to({}, { duration: 1 });
        panel.style.backgroundColor = "lime";
        new MutationObserver(() => {
          if (panel.offsetHeight !== 160) panel.style.backgroundColor = "blue";
        }).observe(clip, { attributes: true });`,
      ),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "a scene with the film's own name plays at its own time",
  async () => {
    expect(
      await colorOfLateScene(
        "main",
        `window.__timelines["main"] = gsap.timeline({ paused: true }).set(".panel", { backgroundColor: "lime" }, 0).set(".panel", { backgroundColor: "blue" }, 0.8).to({}, { duration: 0.2 }, 0.8);`,
      ),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "one half of a cut scene that animates through window.gsap leaves the other half alone",
  async () => {
    expect(
      await colorOfLateScene(
        "cut",
        `window.__timelines["cut"] = window.gsap.timeline({ paused: true }).set(".panel", { backgroundColor: (_index, _panel, reached) => reached.length === 1 ? "lime" : "red" }, 0).to({}, { duration: 1 }, 0);`,
        { cutFromAnEarlierCopy: true },
      ),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "the second half of a cut scene plays on from the cut when its script reuses a registered timeline",
  async () => {
    expect(
      await colorOfLateScene(
        "cut",
        `window.__timelines["cut"] = window.__timelines["cut"] || gsap.timeline({ paused: true });
        window.__timelines["cut"] = gsap.timeline({ paused: true }).set(".panel", { backgroundColor: "lime" }, 0.7).to({}, { duration: 0.5 }, 0.7);`,
        { cutFromAnEarlierCopy: true },
      ),
    ).toBe("green");
  },
  90_000,
);

test.skipIf(!browserExecutable())(
  "the second half of a cut scene uses the SVG mask its own script drew",
  async () => {
    expect(
      await colorOfLateScene(
        "drawn",
        `const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 320 240");
        svg.style.cssText = "position:absolute;inset:0";
        svg.innerHTML = '<mask id="window"><rect width="320" height="240" fill="white"/></mask><rect width="320" height="240" fill="lime" mask="url(#window)"/>';
        document.querySelector(".panel").replaceWith(svg);
        window.__timelines["drawn"] = gsap.timeline({ paused: true }).from(svg, { opacity: 0, duration: 0.1 }).to({}, { duration: 1 });`,
        { cutFromAnEarlierCopy: true },
      ),
    ).toBe("green");
  },
  90_000,
);
