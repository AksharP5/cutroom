import { SCENES, SCENE_NAMES } from "../../../shared/timeline/scene";
import type { Scene } from "../../../shared/timeline/scene";
import type { Clip, Timeline } from "../../../shared/timeline/schema";
import { SelectMenu } from "../../components/SelectMenu";
import { sceneCommands, selectedScenes } from "../keys";
import { editTimeline } from "../timeline";
import { transport } from "../transport";
import { FieldRow } from "./ValueField";

const options: { value: Scene | "none" | "mixed"; label: string }[] = [
  { value: "none", label: "None" },
  ...SCENES.map((scene) => ({ value: scene, label: SCENE_NAMES[scene] })),
];

/** The scene of selected synced pieces, set over each run of them as the scene keys set it. */
export function SceneSection({
  projectId,
  timeline,
  clips,
}: {
  projectId: string;
  timeline: Timeline;
  clips: readonly Clip[];
}) {
  const { scenes, onlySynced } = selectedScenes(timeline, clips);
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
            ...options,
          ]}
          onChange={(next) => {
            if (next === "mixed" || (!mixed && next === value)) return;
            const selection = new Set(clips.map((clip) => clip.id));
            const frame = transport.use.getState().frame;
            void editTimeline(projectId, "Set scene", (current) =>
              sceneCommands(
                current,
                { selection, frame },
                next === "none" ? null : next,
              ),
            );
          }}
        />
      </FieldRow>
    </section>
  );
}
