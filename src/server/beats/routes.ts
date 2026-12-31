import { Hono } from "hono";
import { HttpError } from "../../shared/errors";
import { localMediaPath } from "../../shared/media";
import type { Project } from "../../shared/project";
import { clipEnd } from "../../shared/timeline/apply";
import {
  BeatsEditSchema,
  beatTimeAt,
  clipBeats,
} from "../../shared/timeline/beats";
import type { Beat, ClipBeats } from "../../shared/timeline/beats";
import { clipName } from "../../shared/timeline/labels";
import { projectMutationGuard } from "../projects/authorization";
import { canonicalProjectPath } from "../projects/path";
import type { ReviewService } from "../projects/review";
import { historyWho, parseInput } from "../projects/routes";
import type { ProjectStore } from "../projects/store";
import type { createTimelineRoutes } from "../timeline/routes";
import {
  BEAT_NAME_HINT,
  canSaveBeats,
  findBeats,
  listBeats,
  readBeats,
  writeBeats,
} from "./beats";

export function createBeatRoutes(
  store: ProjectStore,
  reviews: ReviewService,
  timelineSnapshot: ReturnType<typeof createTimelineRoutes>["timelineSnapshot"],
) {
  const api = new Hono();
  api.use("/projects/:id/*", projectMutationGuard(reviews));

  /** The clip, the timeline's rate, and the file whose beats the clip plays. */
  const clipOf = async (
    project: Project,
    clipId: string,
    asked = "index.html",
  ) => {
    const composition = canonicalProjectPath(asked);
    const snapshot = await timelineSnapshot(project, composition);
    if (snapshot.error !== undefined) throw new HttpError(422, snapshot.error);
    const { clips, fps } = snapshot.timeline;
    const clip = clips.find(({ id }) => id === clipId);
    if (!clip) throw new HttpError(404, `Clip ${clipId} was not found.`);
    const path =
      clip.hasAudio && clip.mediaStart !== null && clip.src
        ? localMediaPath(composition, clip.src)
        : null;
    if (!path)
      throw new HttpError(422, `${clipName(clip)} plays no sound file.`);
    return { clip, fps, path };
  };
  const reply = (
    { clip, fps, path }: Awaited<ReturnType<typeof clipOf>>,
    beats: readonly Beat[],
  ): ClipBeats => ({
    path,
    count: beats.length,
    frames: clipBeats(clip, beats, fps).map(({ frame }) => frame),
  });

  api.get("/projects/:id/beats", async (c) =>
    c.json(await listBeats(await store.get(c.req.param("id")))),
  );
  api.get("/projects/:id/beats/:clipId", async (c) => {
    const project = await store.get(c.req.param("id"));
    const played = await clipOf(
      project,
      c.req.param("clipId"),
      c.req.query("composition"),
    );
    return c.json(reply(played, await readBeats(project, played.path)));
  });
  api.post("/projects/:id/beats", async (c) => {
    const project = await store.get(c.req.param("id"));
    const { clipId, edit } = parseInput(BeatsEditSchema, await c.req.json());
    const played = await clipOf(project, clipId, c.req.query("composition"));
    const { clip, fps, path } = played;
    if (!canSaveBeats(path))
      throw new HttpError(422, `Rename the file in Media. ${BEAT_NAME_HINT}`);
    const save = (label: string, change: (beats: Beat[]) => Beat[]) =>
      store.mutate(
        project,
        label,
        () => writeBeats(store, project, path, change),
        historyWho(reviews, c, project),
      );
    if (edit.action === "find") {
      const { beats, bpm, steady } = await findBeats(project, path);
      const saved = await save(`Find beats in ${clipName(clip)}`, () => beats);
      return c.json({
        ...reply(played, saved),
        bpm,
        steady,
      } satisfies ClipBeats);
    }
    const before = await readBeats(project, path);
    if (edit.action === "clear") {
      if (!before.length)
        throw new HttpError(422, `${clipName(clip)} has no beats.`);
      return c.json(
        reply(
          played,
          await save(`Remove beats from ${clipName(clip)}`, () => []),
        ),
      );
    }
    const outside = edit.frames.find(
      (frame) => frame < clip.start || frame >= clipEnd(clip),
    );
    if (outside !== undefined)
      throw new HttpError(
        422,
        `Frame ${outside} is outside ${clipName(clip)}, which plays frames ${clip.start} to ${clipEnd(clip) - 1}.`,
      );
    const wanted = new Set(edit.frames);
    const frameOf = (beat: Beat) => clipBeats(clip, [beat], fps)[0]?.frame;
    if (edit.action === "remove") {
      const held = (beat: Beat) => wanted.has(frameOf(beat) ?? -1);
      if (!before.some(held))
        throw new HttpError(422, "There is no beat to remove there.");
      return c.json(
        reply(
          played,
          await save(`Remove beat from ${clipName(clip)}`, (beats) =>
            beats.filter((beat) => !held(beat)),
          ),
        ),
      );
    }
    const taken = new Set(reply(played, before).frames);
    const added = [...wanted].filter((frame) => !taken.has(frame));
    if (!added.length)
      throw new HttpError(422, "There is already a beat there.");
    return c.json(
      reply(
        played,
        await save(`Add beat to ${clipName(clip)}`, (beats) => [
          ...beats,
          ...added.map((frame) => ({
            time: beatTimeAt(clip, fps, frame),
            strength: 1,
          })),
        ]),
      ),
    );
  });
  return api;
}
