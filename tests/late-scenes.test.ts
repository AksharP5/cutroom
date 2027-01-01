import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserExecutable } from "../src/server/hyperframes/render";
import { frameCaptureUrl } from "../src/client/review";
import { captureFixture, frameColor } from "./frame-capture-fixture";

test.skipIf(!browserExecutable())(
  "a scene later in the film that builds after a file loads is laid out as if it came first",
  async () => {
    const fixture = await captureFixture();
    try {
      await writeFile(
        join(fixture.project.path, "centred.html"),
        `<!doctype html><html><head><style>
          [data-composition-id="centred"] { position: relative; width: 320px; height: 240px; }
          .panel { position: absolute; left: 200px; top: 160px; width: 200px; height: 160px; transform: translate(-50%, -50%); background: red; }
        </style></head><body><div data-composition-id="centred" data-width="320" data-height="240" data-duration="1">
          <div class="panel"></div>
          <script>
            fetch("scene.json").then(() => {
              window.__timelines["centred"] = gsap.timeline({ paused: true }).from(".panel", { scale: 0.9, duration: 0.2 }).set(".panel", { backgroundColor: "lime" }, 0);
              window.__hfForceTimelineRebind?.();
            });
          </script>
        </div></body></html>`,
      );
      await writeFile(
        join(fixture.project.path, "index.html"),
        `<!doctype html><html><head><script src="gsap.min.js"></script><style>html,body{margin:0;background:#00f}</style></head><body><main data-composition-id="main" data-no-timeline data-width="320" data-height="240" data-fps="30" data-duration="2">
          <div id="late" class="clip" data-composition-id="centred" data-composition-src="centred.html" data-start="1" data-duration="1" data-track-index="0"></div>
        </main></body></html>`,
      );
      const frame = await fetch(
        `${fixture.baseUrl}${frameCaptureUrl(fixture.project.id, {
          time: 1.5,
          compositionPath: "index.html",
        })}`,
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
