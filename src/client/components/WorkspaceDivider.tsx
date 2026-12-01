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
