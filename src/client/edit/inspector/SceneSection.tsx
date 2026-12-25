import { SCENES, sceneName } from "../../../shared/timeline/scene";
import type { Scene } from "../../../shared/timeline/scene";
import type {
  Clip,
  Timeline,
  TimelineView,
} from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import { sceneCommands, selectedScenes } from "../keys";
import { editTimeline } from "../timeline";
import { transport } from "../transport";
import { FieldRow } from "./ValueField";
import type { FrameRange } from "../../timeline/math";

/** The scene of selected synced pieces, set over each run of them as the scene keys set it. */
export function SceneSection({
  projectId,
  timeline,
  frame,
  clips,
  stretch,
}: {
  projectId: string;
  timeline: Timeline;
  frame: TimelineView["size"];
  clips: readonly Clip[];
  /** A stretch picked on the scene strip, set in place of the clips. */
  stretch?: FrameRange;
}) {
  const { scenes, onlySynced } = selectedScenes(timeline, clips, stretch);
  if (!onlySynced || !scenes.size) return null;
  const [first] = scenes;
  const value = first ?? "none";
  const mixed = scenes.size > 1;
  return (
    <section className="inspector-section inspector-scene">
      <FieldRow label="Scene">
        <SelectMenu
          label="Scene"
          value={mixed ? "mixed" : value}
          options={[
            ...(mixed ? [{ value: "mixed" as const, label: "Mixed" }] : []),
            { value: "none", label: "None" },
            ...SCENES.map((scene) => ({
              value: scene,
              label: sceneName(scene, frame),
            })),
          ]}
          onChange={(next) => {
            if (next === "mixed" || (!mixed && next === value)) return;
            const selection = new Set(clips.map((clip) => clip.id));
            const frame = transport.use.getState().frame;
            void editTimeline(projectId, "Set scene", (current) =>
              sceneCommands(
                current,
                { selection, frame, scene: stretch },
                next === "none" ? null : next,
              ),
            );
          }}
        />
      </FieldRow>
    </section>
  );
}
