import { fontVariableFamily } from "../../shared/variables";
import { FontMenu } from "./inspector/FontMenu";
import { useTimeline } from "./timeline";
import { useVariables } from "./variables";

const NO_FONTS: readonly string[] = [];

/** The project's fonts as a variable's value, with Add font for one it doesn't have. */
export function FontVariableMenu({
  label,
  value,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
}) {
  const projectId = useVariables((store) => store.projectId);
  const fonts = useTimeline((store) => store.view?.timeline.fonts ?? NO_FONTS);
  if (!projectId) return null;
  return (
    <FontMenu
      projectId={projectId}
      label={label}
      value={fontVariableFamily(value)}
      fonts={fonts}
      disabled={disabled}
      onChange={(font) => font && onChange(font)}
    />
  );
}
