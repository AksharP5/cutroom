import { expect, test } from "bun:test";
import { browserExecutable } from "../src/server/hyperframes/render";
import { titleAttributes, titleStyle } from "../src/server/timeline/titles";
import {
  transitionAttributes,
  transitionStyle,
} from "../src/server/timeline/transitions";
import { defaultTitle } from "../src/shared/timeline/title";

const fps = { num: 30, den: 1 };
const written = (attributes: ReturnType<typeof titleAttributes>) =>
  attributes
    .map(([name, value]) => (value === null ? "" : ` ${name}="${value}"`))
    .join("");
const dip = (edge: "in" | "out") =>
  written(
    transitionAttributes(
      edge,
      { kind: "dip", duration: 6, alignment: "center" },
      edge === "out",
      fps,
    ),
  );

test.skipIf(!browserExecutable())(
  "titles fade and dips go to black however long the page takes to open",
  async () => {
    const { default: puppeteer } = await import("puppeteer-core");
    const runtime = Bun.file(
      new URL(
        "hyperframe.runtime.iife.js",
        import.meta.resolve("@hyperframes/producer"),
      ),
    );
    const html = `<!doctype html><html><head>
      <script src="/runtime.js"></script>${titleStyle([])}${transitionStyle()}
      <style>
        @keyframes arrive { from { opacity: 0 } }
        #mark::before { content: "Live"; animation: arrive 0.2s linear }
        #finished { animation: arrive 0.2s linear }
      </style></head><body>
      <main id="main" data-composition-id="main" data-no-timeline data-width="640" data-height="360" data-duration="3">
        <div id="leaving" class="clip" data-start="0" data-duration="1" data-track-index="0"${dip("out")}></div>
        <div id="arriving" class="clip" data-start="0.8" data-duration="1" data-track-index="0"${dip("in")}${dip("out")}></div>
        <div id="title" class="clip" data-start="1" data-duration="0.35" data-track-index="1"${written(titleAttributes(defaultTitle(fps), fps))}>Alex Rivera</div>
        <div id="mark" class="clip" data-start="2" data-duration="1" data-track-index="2"></div>
        <div id="finished" class="clip" data-start="2" data-duration="1" data-track-index="3"></div>
      </main>
      <script>
        window.ended = [];
        addEventListener("animationend", (event) => ended.push(event.target.id));
        document.getElementById("finished").getAnimations()[0].finish();
      </script>
      <script src="/slow.js"></script></body></html>`;
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/runtime.js") return new Response(runtime);
        if (pathname !== "/slow.js")
          return new Response(html, {
            headers: { "content-type": "text/html" },
          });
        await Bun.sleep(1000);
        return new Response("", {
          headers: { "content-type": "text/javascript" },
        });
      },
    });
    const browser = await puppeteer.launch({
      executablePath: browserExecutable(),
      headless: true,
      args: ["--no-sandbox", "--mute-audio"],
    });
    try {
      const page = await browser.newPage();
      await page.goto(server.url.href);
      await page.waitForFunction("window.__renderReady === true");
      const opacity = (id: string, time: number, pseudo?: string) =>
        page.evaluate(
          (id, time, pseudo) => {
            const { __player: player } = window as Window & {
              __player?: { renderSeek(time: number): void };
            };
            if (!player) throw new Error("The player did not start.");
            player.renderSeek(time);
            return Number(
              getComputedStyle(document.getElementById(id)!, pseudo).opacity,
            );
          },
          id,
          time,
          pseudo,
        );
      expect(await page.evaluate("ended")).toEqual(["finished"]);
      expect(await opacity("arriving", 0.85)).toBe(0);
      expect(await opacity("arriving", 1.05)).toBe(1);
      expect(await opacity("title", 1)).toBe(0);
      expect(await opacity("title", 1.2)).toBe(1);
      expect(await opacity("mark", 2, "::before")).toBe(0);
      expect(await opacity("mark", 2.1, "::before")).toBeCloseTo(0.5);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30_000,
);
