import { expect, test } from "bun:test";
import { join } from "node:path";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { AGENT_HEADER } from "../src/shared/review";
import { TimelineViewSchema } from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "an agent hears when a title it adds covers the speaker's head, and not when the head is clear or out of sight",
  async () => {
    const fixture = await projectFixture();
    const { app, store, review } = fixture;
    app.route("/api/cutroom", createTimelineRoutes(store, review));
    try {
      const project = await store.create({ name: "Titles", duration: 20 });
      const made = Bun.spawnSync([
        "ffmpeg",
        ...["-v", "error", "-f", "lavfi", "-i", "color=gray:s=64x36:r=30:d=20"],
        join(project.path, "cam.mp4"),
      ]);
      expect(made.exitCode, made.stderr.toString()).toBe(0);
      const camera = Bun.file(join(project.path, "cam.mp4"));
      await Bun.write(join(project.path, "scr.mp4"), camera);
      await Bun.write(join(project.path, "street.mp4"), camera);
      const video = (id: string, track: number, start: number, link = "") =>
        `<video id="${id}" muted src="${id}.mp4" ${link} data-start="${start}" data-duration="${20 - start}" data-track-index="${track}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain"></video>`;
      const page = Bun.file(join(project.path, "index.html"));
      await Bun.write(
        page,
        (await page.text()).replace(
          "</main>",
          `${video("scr", 0, 0, 'data-link="g"')}\n${video("cam", 1, 0, 'data-link="g"')}\n${video("street", 2, 15)}\n</main>`,
        ),
      );
      const path = `/api/cutroom/projects/${project.id}`;
      const edit = async (commands: unknown[], agent = true) => {
        const { revision } = TimelineViewSchema.parse(
          await (await app.request(`${path}/timeline`)).json(),
        );
        const response = await app.request(`${path}/commands`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(agent && { [AGENT_HEADER]: "external" }),
          },
          body: JSON.stringify({ expectedRevision: revision, commands }),
        });
        expect(response.status, await response.clone().text()).toBe(200);
        return TimelineViewSchema.parse(await response.json()).notices ?? [];
      };
      await edit([
        { type: "setSource", src: "cam.mp4", role: "camera" },
        { type: "setSource", src: "scr.mp4", role: "screen" },
        { type: "setScene", from: 300, to: 450, scene: "screen" },
      ]);
      let track = 3;
      const title = (text: string, at: number, look: object = {}) => ({
        type: "insert",
        track: track++,
        at,
        clip: {
          id: `title-${track}`,
          kind: "title",
          text,
          duration: 60,
          title: { plate: "#000000b3", ...look },
        },
      });

      expect(await edit([title("The hardware", 0)])).toEqual([]);
      expect(await edit([title("Run it every night", 0)])).toEqual([]);
      const backup = title("I had a backup.", 30, { position: "center" });
      const [warning] = await edit([backup]);
      expect(warning).toContain(
        `"I had a backup." may cover the speaker's head at 1s`,
      );
      expect(warning).toContain("timeline_view");
      expect(warning).toContain("setSource");
      const other = title("Next", 90, { position: "center" });
      const [next] = await edit([other]);
      expect(next).toContain(`"Next" may cover the speaker's head at 3s`);
      const clipIds = [backup.clip.id, other.clip.id];
      const move = (x: number) => edit([{ type: "setClips", clipIds, x }]);
      expect(await move(650)).toEqual([]);
      expect(await move(0)).toEqual([warning, next]);
      const show = (enabled: boolean) =>
        edit([{ type: "setClipsEnabled", clipIds, enabled }]);
      expect(await show(false)).toEqual([]);
      expect(await show(true)).toEqual([warning, next]);
      const long = "The copy somewhere else";
      expect(await edit([title(long, 90)])).toHaveLength(1);
      // The screen alone shows here, and later another video covers the camera.
      expect(await edit([title(long, 330)])).toEqual([]);
      expect(await edit([title(long, 480)])).toEqual([]);
      expect(await edit([title(long, 150)], false)).toEqual([]);

      await edit([
        {
          type: "setSource",
          src: "cam.mp4",
          head: { x: 0.65, y: 0.1, width: 0.3, height: 0.65 },
        },
      ]);
      expect(await edit([title(long, 210)])).toEqual([]);
      const [known] = await edit([
        title(long, 210, { position: "lower-right" }),
      ]);
      expect(known).toStartWith(`"${long}" may cover the speaker's head`);
      expect(known).not.toContain("setSource");
    } finally {
      await fixture.close();
    }
  },
);
