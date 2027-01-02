import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  overlayCache,
  type Overlay,
} from "../src/server/hyperframes/overlayCache";
import cutroom from "../package.json" with { type: "json" };

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a moved layer reuses only the same local frames, settings and reachable assets",
  async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "overlay-cache-"));
    const dir = join(projectDir, ".cutroom/cache/overlays");
    const scene = join(projectDir, "scenes/card.html");
    const font = join(projectDir, "font.woff2");
    const output = join(projectDir, ".cutroom/render.mov");
    const signal = new AbortController().signal;
    const layer: Overlay = {
      projectDir,
      entryFile: "index.html",
      html: `<div data-composition-id="main" data-width="64" data-height="64" data-duration="10"><div data-composition-src="scenes/card.html" data-start="1" data-duration="2"></div></div>`,
      fps: { num: 30, den: 1 },
      start: 36,
      end: 39,
      holds: [36, 38],
      sources: {},
    };
    const cache = (changes: Partial<Overlay> = {}) =>
      overlayCache({ ...layer, ...changes }, signal);
    try {
      await mkdir(join(projectDir, "scenes"));
      await mkdir(join(projectDir, ".cutroom"));
      await writeFile(join(projectDir, layer.entryFile), layer.html);
      await writeFile(scene, '<template><link href="card.css"></template>');
      await writeFile(
        join(projectDir, "scenes/card.css"),
        "@font-face{src:url(../font.woff2)}",
      );
      await writeFile(font, "font");
      await utimes(font, 1000, 1000);
      await Bun.$`ffmpeg -v error -f lavfi -i color=size=64x64:rate=30 -frames:v 3 -c:v prores_ks -pix_fmt yuva444p10le ${output}`;
      await (await cache({ end: 40 })).save(output);
      expect(await readdir(dir)).toEqual([]);
      const first = await cache();
      await first.save(output);
      const [name] = await readdir(dir);
      const moved = await cache({
        html: layer.html.replace('data-start="1"', 'data-start="3"'),
        start: 96,
        end: 99,
        holds: [96, 98],
        sources: { [join(projectDir, "other.html")]: "unrelated" },
      });
      expect(await moved.restore(join(projectDir, ".cutroom/moved.mov"))).toBe(
        true,
      );
      for (const change of [
        { start: 37, end: 40, holds: [37, 39] },
        { fps: { num: 24, den: 1 } },
        { html: layer.html.replace('data-width="64"', 'data-width="32"') },
        { sources: { [scene]: "<div>new words</div>" } },
      ])
        expect(
          await (await cache(change)).restore(join(projectDir, "wrong.mov")),
        ).toBe(false);
      await writeFile(font, "bold");
      await utimes(font, 1000, 1000);
      expect(
        await (await cache()).restore(join(projectDir, "old-font.mov")),
      ).toBe(false);
      await rm(join(dir, name!));
      await first.save(output);
      expect(await readdir(dir)).toEqual([]);

      const { version } = cutroom;
      await (await cache()).save(output);
      cutroom.version = "0.0.0";
      const updated = await cache();
      cutroom.version = version;
      expect(
        await updated.restore(join(projectDir, ".cutroom/old-look.mov")),
      ).toBe(false);
      expect(
        await (await cache()).restore(join(projectDir, ".cutroom/own.mov")),
      ).toBe(true);

      const old = join(dir, `overlay-${"0".repeat(64)}.mov`);
      await writeFile(old, "");
      await truncate(old, 10_000_000_000);
      await utimes(old, 1000, 1000);
      await writeFile(join(dir, "other.mov"), "not a cache entry");
      await (await cache()).save(output);
      expect(await readdir(dir)).toHaveLength(2);
      expect(await Bun.file(old).exists()).toBe(false);
      expect(await Bun.file(join(dir, "other.mov")).text()).toBe(
        "not a cache entry",
      );

      const image = join(projectDir, "card.png");
      await writeFile(image, "pink");
      await writeFile(
        scene,
        `<div style="background-image:image-set('/card.png' 1x)"></div>`,
      );
      await (await cache()).save(output);
      await writeFile(image, "green");
      expect(await (await cache()).restore(join(dir, "stale.mov"))).toBe(false);

      await writeFile(
        scene,
        `<script>window.addEventListener('hf-seek', e => draw(e.detail.time, '/card' + '.png'))</script>`,
      );
      await (await cache()).save(output);
      await mkdir(join(projectDir, "renders"));
      await writeFile(join(projectDir, "renders/last-export.mp4"), "export");
      await mkdir(join(projectDir, ".hyperframes"));
      await writeFile(join(projectDir, ".hyperframes/render-outputs.json"), "");
      await writeFile(join(projectDir, "cutroom.json"), "{}");
      expect(await (await cache()).restore(join(dir, "same.mov"))).toBe(true);
      const later = await cache({
        html: layer.html.replace('data-start="1"', 'data-start="3"'),
        start: 96,
        end: 99,
        holds: [96, 98],
      });
      expect(await later.restore(join(dir, "shifted.mov"))).toBe(false);
      await writeFile(image, "pink");
      expect(await (await cache()).restore(join(dir, "stale.mov"))).toBe(false);

      // A script that only animates its own page draws the same frames wherever the scene moves.
      const animate = (y: number) =>
        `<div id="card"></div><script>const tl = gsap.timeline({ paused: true }); tl.to("#card", { y: ${y} }); window.__timelines ??= {}; window.__timelines.card = tl;</script>`;
      await writeFile(scene, animate(9));
      await (await cache()).save(output);
      await writeFile(join(projectDir, "scenes/other.html"), "another scene");
      const after = await cache({
        html: layer.html
          .replace('data-start="1"', 'data-start="3"')
          .replace("</div></div>", "</div>\n\n</div>"),
        start: 96,
        end: 99,
        holds: [96, 98],
      });
      expect(await after.restore(join(dir, "carried.mov"))).toBe(true);
      await writeFile(scene, animate(10));
      expect(await (await cache()).restore(join(dir, "stale.mov"))).toBe(false);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  },
);
