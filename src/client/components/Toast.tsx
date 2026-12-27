import { useEffect, useState } from "react";
import { NO_COMPOSITION_ROOT, showToast, useWorkspace } from "../workspace";

/** The one notice slot: what an edit did, an agent's edit, or something that failed. */
export function Toast() {
  const text = useWorkspace((state) => state.toast);
  const tone = useWorkspace((state) => state.toastTone);
  const actions = useWorkspace((state) => state.toastActions);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => setLeaving(false), [text]);
  if (!text) return <EditorError />;
  return (
    <div
      className="toast"
      data-tone={tone}
      data-leaving={leaving || undefined}
      role={tone === "info" ? "status" : "alert"}
      onTransitionEnd={(event) => {
        if (leaving && event.propertyName === "opacity") {
          setLeaving(false);
          showToast("");
        }
      }}
    >
      <span title={text}>{text}</span>
      {actions.map(({ label, run }) => (
        <button key={label} onClick={run}>
          {label}
        </button>
      ))}
      <button onClick={() => setLeaving(true)}>Dismiss</button>
    </div>
  );
}

/**
 * A failure the editor is still in, shown while no notice is. It goes when its side recovers;
 * Dismiss hides it until it recurs.
 */
function EditorError() {
  const { timeline, viewer, previewFrame, preferences } = useWorkspace(
    (state) => state.editorErrors,
  );
  // The timeline itself explains a missing composition root, with Open source.
  const errors = [timeline, previewFrame ?? viewer, preferences]
    .filter((error) => error !== null)
    .filter((error) => error !== NO_COMPOSITION_ROOT);
  const key = errors.join("\n");
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  useEffect(
    () =>
      setDismissed((current) =>
        current.filter((error) => key.split("\n").includes(error)),
      ),
    [key],
  );
  const error = errors.find((message) => !dismissed.includes(message));
  if (!error) return null;
  return (
    <div className="toast editor-error" data-tone="error" role="alert">
      <span title={error}>{error}</span>
      <button onClick={() => setDismissed((current) => [...current, error])}>
        Dismiss
      </button>
    </div>
  );
}
