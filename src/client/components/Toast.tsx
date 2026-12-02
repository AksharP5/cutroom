import { useEffect, useState } from "react";
import { showToast, useWorkspace } from "../workspace";

/** The one notice slot: what an edit did, an agent's edit, or something that failed. */
export function Toast() {
  const text = useWorkspace((state) => state.toast);
  const tone = useWorkspace((state) => state.toastTone);
  const actions = useWorkspace((state) => state.toastActions);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => setLeaving(false), [text]);
  if (!text) return null;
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
