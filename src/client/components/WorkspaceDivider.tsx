import { useWorkspace } from "../workspace";
import { Divider } from "./Divider";

export function WorkspaceDivider() {
  const dockedInspector = useWorkspace((state) => state.inspector);
  return (
    <Divider
      axis="x"
      grows="forward"
      storageKey="cutroom.leftWidth"
      className="workspace-divider"
      label="Resize left panel"
      controls="work-panel"
      refit={dockedInspector}
      pane={(workspace) => {
        const style = getComputedStyle(workspace);
        const token = (name: string) =>
          parseFloat(style.getPropertyValue(name));
        let width = token("--width-left");
        return {
          observe: workspace,
          limits() {
            const minimum = token("--width-left-min");
            const reserve = dockedInspector ? token("--width-inspector") : 0;
            const room =
              workspace.clientWidth -
              token("--width-centre-min") -
              reserve -
              parseFloat(style.columnGap);
            return {
              min: minimum,
              max: Math.max(minimum, Math.min(token("--width-left-max"), room)),
            };
          },
          preferred: () => token("--width-left"),
          measure: () => width,
          apply(size) {
            if (size === null) {
              workspace.style.removeProperty("grid-template-columns");
              return;
            }
            width = size;
            workspace.style.gridTemplateColumns = `${width}px minmax(0, 1fr)`;
          },
        };
      }}
    />
  );
}

/** The seam between Media and the Agent, Review and Script panel below it. */
export function MediaDivider() {
  return (
    <Divider
      axis="y"
      grows="forward"
      storageKey="cutroom.mediaHeight"
      className="media-divider"
      label="Resize media panel"
      pane={(workspace) => {
        const body = () => workspace.querySelector<HTMLElement>(".media-body");
        const panel = () =>
          workspace.querySelector<HTMLElement>(".media-panel");
        const style = getComputedStyle(workspace);
        const token = (name: string) =>
          parseFloat(style.getPropertyValue(name));
        return {
          observe: workspace,
          limits() {
            // The search field above two whole rows and the list's padding.
            const min =
              token("--space-2") +
              token("--size-row") +
              token("--size-media-row") * 2 +
              8;
            const work =
              workspace.querySelector<HTMLElement>(".work-panel")
                ?.offsetHeight ?? 0;
            const room =
              (body()?.offsetHeight ?? 0) + work - token("--work-panel-min");
            return { min, max: Math.max(min, room) };
          },
          preferred: () => null,
          measure: () => body()?.offsetHeight ?? 0,
          apply: (size) =>
            size === null
              ? workspace.style.removeProperty("--media-height")
              : workspace.style.setProperty("--media-height", `${size}px`),
        };
      }}
    />
  );
}
