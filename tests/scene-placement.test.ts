import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  readFile,
  rm,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createCaptionRoutes } from "../src/server/captions/routes";
import { createHyperframesApi } from "../src/server/hyperframes/api";
import { createMediaService } from "../src/server/media/service";
import { createTimelineRoutes } from "../src/server/timeline/routes";
import { createTranscriptService } from "../src/server/transcript/service";
import { PipelineResponseSchema } from "../src/shared/pipeline";
import { TrackGainPreviewSchema } from "../src/shared/preview";
import type { Applied } from "../src/shared/preview";
import {
  TimelineViewSchema,
  type CommandInput,
} from "../src/shared/timeline/schema";
import { projectFixture } from "./project-fixture";

async function switchScene(
  motion: boolean | "static",
  sound?:
    | "original"
    | "copy"
    | "changed"
    | "evicted"
    | "late"
    | "replaced"
    | "levels"
    | "reopened",
  /** A caption word whose element id matches the camera's before or after the switch. */
  shared?: {
    word: string;
    id: string;
    when: "before" | "after";
    mentioned?: boolean;
  },
) {
  const fixture = await projectFixture();
  const { store, review, app, request } = fixture;
  // Probes finish only once a page has opened, or a quick one would leave nothing to confirm.
  const opened = Promise.withResolvers<void>();
  const media = createMediaService({
    removeDirectory: async (directory) => {
      await opened.promise;
      await rm(directory, { recursive: true, force: true });
    },
  });
  const editor = createHyperframesApi(store, review, media);
  const timeline = createTimelineRoutes(store, review, editor.checkPlacement);
  app.route("/api/cutroom", timeline);
  app.route(
    "/api/cutroom",
    createCaptionRoutes(
      store,
      review,
      createTranscriptService(store, timeline.editInWindow),
      timeline.editInWindow,
    ),
  );
  app.route("/api", editor);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
  });
  try {
    const create = () =>
      store.create({
        name: "Take",
        width: 640,
        height: 360,
        fps: { num: 24, den: 1 },
        duration: 10,
      });
    const project = await create();
    const { id, path } = project;
    const camera = join(path, "assets/camera.mp4");
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=s=640x360:r=24:d=10",
      ...(sound ? ["-f", "lavfi", "-i", "sine=d=10"] : []),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      camera,
    ]);
    await copyFile(camera, join(path, "assets/screen.mp4"));
    const voice = sound === "copy" ? "assets/camera.mp4" : "assets/voice.mkv";
    if (sound && sound !== "copy")
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-i",
        camera,
        "-c:v",
        "copy",
        "-c:a",
        sound === "levels" ? "pcm_s24le" : "copy",
        join(path, voice),
      ]);
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=d=10",
      join(path, "assets/voice.wav"),
    ]);
    const api = `/projects/${id}`;
    const read = async (base = api) =>
      TimelineViewSchema.parse(
        await (await request(`${base}/timeline`)).json(),
      );
    const edit = async (commands: CommandInput[], base = api) => {
      const result = await request(`${base}/commands`, "POST", {
        composition: "index.html",
        expectedRevision: (await read(base)).revision,
        label: "Switch scene",
        commands,
      });
      expect(result.status).toBe(200);
    };
    const roles = ["camera", "screen"] as const;
    const clips = (src: string): CommandInput[] => [
      ...roles.map((role, track): CommandInput => ({
        type: "insert",
        track,
        at: 0,
        clip: {
          kind: "video",
          id: role,
          src: `assets/${role}.mp4`,
          duration: 240,
          muted: true,
        },
      })),
      {
        type: "insert",
        track: 2,
        at: 0,
        clip: {
          kind: "audio",
          id: "voice",
          src,
          duration: 240,
        },
      },
      { type: "link", clipIds: [...roles, "voice"] },
      { type: "setTrack", index: 2, volume: 0.8 },
    ];
    const scenes: CommandInput[] = [
      ...roles.map((role): CommandInput => ({
        type: "setSource",
        src: `assets/${role}.mp4`,
        role,
      })),
      ...(motion === "static"
        ? [
            { type: "split", at: 120 } as const,
            { type: "setScene", from: 0, to: 24, scene: "screen" } as const,
            { type: "setScene", from: 24, to: 240, scene: "side" } as const,
          ]
        : [
            { type: "setScene", from: 0, to: 192, scene: "screen" } as const,
            { type: "setScene", from: 192, to: 240, scene: "side" } as const,
          ]),
    ];
    await edit(clips(sound ? voice : "assets/voice.wav"));
    await edit(scenes);
    if (shared) {
      const words = [
        { id: "w1", text: shared.word, start: 0.5, end: 1 },
        ...(shared.mentioned
          ? [{ id: "w2", text: shared.id, start: 6, end: 6.5 }]
          : []),
      ];
      const transcript = await request(`${api}/transcripts/import`, "POST", {
        mediaPath: "assets/camera.mp4",
        words,
      });
      const { id: transcriptId } = z
        .object({ id: z.string() })
        .parse(await transcript.json());
      const captions = await request(`${api}/captions`, "POST", {
        action: "generate",
        transcriptId,
      });
      expect(captions.status).toBe(200);
    }
    const levels = sound === "levels" || sound === "reopened";
    if (levels) {
      const automation = {
        volume: [
          { frame: 0, gain: 1 },
          { frame: 239, gain: 0.9 },
        ],
      };
      await edit([
        {
          type: "insert",
          track: 3,
          at: 0,
          clip: { kind: "audio", src: voice, id: "other", duration: 240 },
        },
      ]);
      await edit([{ type: "setClip", clipId: "voice", automation }]);
      if (sound === "reopened")
        await edit([{ type: "setClip", clipId: "voice", volume: 0.38 }]);
    }
    if (motion === true) {
      await edit([
        {
          type: "insert",
          track: 3,
          at: 0,
          clip: {
            kind: "title",
            id: "headline",
            text: "Headline",
            duration: 240,
          },
        },
      ]);
      await mkdir(join(path, ".hyperframes"), { recursive: true });
      await writeFile(
        join(path, ".hyperframes/studio-motion.json"),
        JSON.stringify({
          motions: [
            {
              kind: "gsap-motion",
              target: {
                sourceFile: "index.html",
                selector:
                  'main:has(#camera[data-cutroom-scene-steps*="camera"]) #headline',
              },
              from: { x: 0 },
              to: { x: 500 },
              start: 0,
              duration: 5,
            },
          ],
        }),
      );
    }
    const open = async (page: string, base = api) => {
      const redirect = await fetch(
        `${server.url.origin}/api${base}/isolated-preview?document=${page}`,
        { redirect: "manual" },
      );
      const url = new URL(redirect.headers.get("location")!, server.url);
      const result = await fetch(url, {
        headers: {
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      });
      const html = await result.text();
      opened.resolve();
      const shown = /cutroom-mix-signature" content="([^"]+)"/.exec(html)![1]!;
      const status = async () =>
        (await fetch(`${url}&cutroom-status=1&cutroom-layout=1`)).json();
      const plan = async (
        signature = shown,
        applied?: Applied,
        level?: string,
      ) =>
        PipelineResponseSchema.parse(
          await (
            await request(
              `${base}/pipeline?` +
                new URLSearchParams({
                  placement: page,
                  shown: signature,
                  ...(applied && { applied: JSON.stringify(applied) }),
                  ...(level && { level }),
                }),
            )
          ).json(),
        );
      const switchCamera = () =>
        edit([{ type: "setScene", from: 48, to: 192, scene: "camera" }], base);
      return { html, status, shown, plan, switchCamera };
    };
    const openOther = async () => {
      const other = await create();
      const otherApi = `/projects/${other.id}`;
      await cp(join(path, "assets"), join(other.path, "assets"), {
        recursive: true,
      });
      await edit(clips("assets/voice.wav"), otherApi);
      await edit(scenes, otherApi);
      return open("other", otherApi);
    };
    const active = sound === "copy" ? await openOther() : undefined;
    if (active)
      expect(await active.status()).toMatchObject({ placement: true });
    const { html, status, shown, plan, switchCamera } = await open("first");
    // The camera and a caption word carry the same id on the page shown before or after the switch.
    const sharing = (page: string) =>
      [...page.matchAll(/<(\w+)\b[^>]*>/g)]
        .filter(([tag]) => tag.includes(` data-hf-id="${shared?.id}"`))
        .map(([tag, name]) =>
          name === "video" ? /\sid="([^"]+)"/.exec(tag)?.[1] : name,
        );
    if (motion === "static") {
      const undo = async () =>
        expect((await request(`${api}/history/undo`, "POST", {})).ok).toBe(
          true,
        );
      const { id: whole } = (await read()).timeline.clips.find(
        (c) => c.kind === "video" && c.track === 0 && c.start === 120,
      )!;
      const source = join(path, "index.html");
      const tag = (page: string) =>
        new RegExp(`<video[^>]*id="${whole}"[^>]*>`).exec(page)![0];
      const saved = await readFile(source, "utf8");
      expect(tag(saved)).toContain('data-cutroom-scene="side"');
      expect(tag(saved)).toContain("clip-path: inset(");
      // Into and across a static Side shot: its generated geometry gives way to a held or full Camera.
      await switchCamera();
      expect((await plan()).placement?.page).toBe("first");
      await undo();
      await edit([{ type: "setScene", from: 120, to: 240, scene: "camera" }]);
      expect(tag(await readFile(source, "utf8"))).not.toContain("clip-path");
      expect((await plan()).placement?.page).toBe("first");
      await undo();
      expect(await readFile(source, "utf8")).toBe(saved);
      // An inset written by hand is not the scene's, so the page that shows it is not reused.
      await writeFile(
        source,
        saved.replace(tag(saved), (found) =>
          found.replace(/([\d.]+)px\)/, (_, left) => `${Number(left) + 10}px)`),
        ),
      );
      const crop = await open("crop");
      expect(await crop.status()).toMatchObject({ placement: true });
      expect(
        (await read()).timeline.clips.find((c) => c.id === whole),
      ).toMatchObject({ scene: "side" });
      await crop.switchCamera();
      expect((await crop.plan()).placement).toBeUndefined();
      return;
    }
    if (active)
      expect(await active.status()).toMatchObject({ placement: true });
    if (sound) {
      const completed = async (kind: "probe" | "sound") => {
        let result = await media.request(project, voice, kind);
        while (
          result.state.status === "queued" ||
          result.state.status === "running"
        ) {
          await Bun.sleep(10);
          result = await media.request(project, voice, kind);
        }
        expect(result.state.status).toBe("done");
        return result.artifact!;
      };
      const artifact = await completed("probe");
      if (sound === "levels") {
        // This page opened before the WAV existed. It must keep the original even once the copy is ready.
        expect(await media.soundFormat(project, voice)).toBe("wav");
        await completed("sound");
      }
      if (sound === "changed") {
        await utimes(join(path, voice), 1, 1);
        expect(await completed("probe")).not.toBe(artifact);
      }
      if (sound === "evicted") await unlink(artifact);
      const newer =
        sound === "late"
          ? await openOther()
          : sound === "replaced"
            ? await open("newer")
            : undefined;
      expect(await status()).toMatchObject({
        linked: true,
        placement: sound === "original" || sound === "late" || levels,
      });
      if (newer)
        expect(await newer.status()).toMatchObject({ placement: true });
      if (sound === "late" && newer) {
        await newer.switchCamera();
        expect((await newer.plan()).placement?.page).toBe("other");
      }
      if (active) {
        await active.switchCamera();
        expect((await active.plan()).placement?.page).toBe("other");
      }
    }
    const before = await read();
    if (shared?.when === "before")
      expect(sharing(html)).toEqual(["camera", "span"]);
    await switchCamera();
    const target = await plan();
    if (shared?.mentioned) {
      expect(target.placement).toBeUndefined();
      expect(sharing((await open("fresh")).html)).toEqual(["camera", "span"]);
      return;
    }
    if (sound === "levels") {
      const initial = { ...target.placement!.after, clip: null };
      const lower = { type: "setClip", clipId: "voice", volume: 0.38 } as const;
      await edit([lower]);
      expect((await plan(shown, initial)).placement).toBeUndefined();
      expect((await plan(shown, initial, "other")).placement).toBeUndefined();
      const saved = (await plan(shown, initial, "voice")).placement!;
      expect(saved.mix.clip).toMatchObject({
        id: "voice",
        src: voice,
        from: null,
        to: "0.38",
      });
      expect(saved.after.timeline).toBe((await read()).revision);
      const held = { ...saved.after, clip: { id: "voice", level: "0.38" } };
      const next = saved.mix.clip!.next;
      expect((await request(`${api}/history/undo`, "POST", {})).ok).toBe(true);
      const undo = (await plan(next, held)).placement!;
      expect(undo.after).toEqual(target.placement!.after);
      expect(undo.mix.clip).toMatchObject({
        id: "voice",
        from: "0.38",
        to: null,
        next: shown,
      });
      await edit([lower, { ...lower, clipId: "other" }]);
      expect((await plan(shown, initial, "voice")).placement).toBeUndefined();
      return;
    }
    if (sound === "reopened") {
      const initial = { ...target.placement!.after, clip: null };
      const raise = { type: "setClip", clipId: "voice", volume: 0.57 } as const;
      await edit([raise]);
      const saved = (await plan(shown, initial, "voice")).placement!;
      expect(saved.mix.clip).toMatchObject({
        id: "voice",
        from: "0.38",
        to: "0.57",
      });
      const held = { ...saved.after, clip: { id: "voice", level: "0.57" } };
      const next = saved.mix.clip!.next;
      expect((await request(`${api}/history/undo`, "POST", {})).ok).toBe(true);
      const undo = (await plan(next, held)).placement!;
      expect(undo.after).toEqual(target.placement!.after);
      expect(undo.mix.clip).toMatchObject({
        from: "0.57",
        to: "0.38",
        next: shown,
      });
      await edit([{ ...raise, volume: null }]);
      expect((await plan(shown, initial, "voice")).placement).toBeUndefined();
      expect((await request(`${api}/history/undo`, "POST", {})).ok).toBe(true);
      await edit([raise, { ...raise, clipId: "other", volume: 0.5 }]);
      expect((await plan(shown, initial, "voice")).placement).toBeUndefined();
      return;
    }
    if (sound) {
      expect(!!target.placement).toBe(sound === "original" || sound === "late");
      return;
    }
    const comparison = await fetch(
      `${server.url.origin}/api${api}/isolated-preview?cutroom-mix=1&cutroom-layout=first&cutroom-shown=${encodeURIComponent(shown)}`,
    );
    const { binding } = TrackGainPreviewSchema.parse(await comparison.json());
    if (motion) {
      expect(target.placement).toBeUndefined();
      expect(binding).toBeUndefined();
      return;
    }
    expect(binding).toEqual(target.placement);
    expect(target.placement).toMatchObject({
      page: "first",
      mix: { signature: shown },
      before: { timeline: before.revision },
      after: { source: target.revision, timeline: (await read()).revision },
    });
    expect((await plan("different")).placement).toBeUndefined();
    const source = join(path, "index.html");
    const saved = await readFile(source, "utf8");
    await writeFile(source, saved.replace("</head>", "\n</head>"));
    expect((await plan()).placement).toBeUndefined();
    await writeFile(source, saved);
    const next = await open("next");
    if (shared?.when === "after")
      expect(sharing(next.html)).toEqual(["camera", "span"]);
    expect((await plan()).placement).toBeUndefined();
  } finally {
    opened.resolve();
    await server.stop(true);
    await media.dispose();
    await fixture.close();
  }
}

test("only a verified placement on the open page can use its loaded mix", () =>
  switchScene(false));
test("one linked level and its Undo keep the page, but a wrong clip or two levels do not", () =>
  switchScene(false, "levels"));
test("a Camera switch over a static Side shot keeps the page only for its generated geometry", () =>
  switchScene("static"));
test("a level the page opened with can change and Undo in place, but not back to unity or with a second clip", () =>
  switchScene(false, "reopened"));
test("Studio motion can target a title through the changed camera attributes, so neither path retains the page", () =>
  switchScene(true));
// Each word's element id, hashed from its content, equals the camera's id before or after the switch.
test("a caption word sharing the camera's id keeps the page, as its own file names it either way", () =>
  switchScene(false, undefined, {
    word: "takehj1s",
    id: "hf-6rkx",
    when: "before",
  }));
test("a caption word taking the switched camera's id keeps the page, as its own file names it either way", () =>
  switchScene(false, undefined, {
    word: "take3puh",
    id: "hf-u93x",
    when: "after",
  }));
test("a shared id the page mentions elsewhere could select the camera, so the switch takes the full check", () =>
  switchScene(false, undefined, {
    word: "take3puh",
    id: "hf-u93x",
    when: "after",
    mentioned: true,
  }));
for (const sound of [
  "original",
  "copy",
  "changed",
  "evicted",
  "late",
  "replaced",
] as const)
  test(`placement checks a first-open sound probe at page authorization: ${sound}`, () =>
    switchScene(false, sound));
