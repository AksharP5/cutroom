import { useRef } from "react";
import { z } from "zod";
import { MEDIA_TRASH } from "../shared/media";
import { api, json, reportCommittedEntry } from "./api";
import { closeModal, Modal } from "./components/Modal";
import { stepHistory } from "./edit/timeline";
import { showToast } from "./workspace";

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Moves a file to the project's trash, with Undo in the notice. Resolves how many uses it has when
 * the person must confirm first, or null once it is gone.
 */
export async function removeFile(
  projectId: string,
  path: string,
  confirmUsed: boolean,
) {
  const base = `/projects/${encodeURIComponent(projectId)}/media`;
  if (!confirmUsed) {
    const { uses } = await api(
      `${base}/uses?path=${encodeURIComponent(path)}`,
      z.object({ uses: z.number() }),
    );
    if (uses) return uses;
  }
  const response = await fetch(`/api/cutroom${base}/remove`, {
    ...json("POST", { path, confirmUsed }),
    headers: { "content-type": "application/json" },
  });
  const body: unknown = await response.json();
  const asked = z.object({ uses: z.number().positive() }).safeParse(body);
  if (response.status === 409 && asked.success && !confirmUsed)
    return asked.data.uses;
  if (!response.ok)
    throw new Error(
      z.object({ error: z.string() }).safeParse(body).data?.error ??
        `The file could not be removed (${response.status}).`,
    );
  reportCommittedEntry(`${base}/remove`, response.headers);
  // A remove history could not record still moved the file; it just has no Undo.
  const { historyId } = z
    .object({ historyId: z.string().optional() })
    .parse(body);
  const dismiss = showToast(
    `Moved ${fileName(path)} to the project's ${MEDIA_TRASH} folder.`,
    historyId
      ? {
          label: "Undo",
          run: () => {
            dismiss();
            void stepHistory(projectId, "undo", historyId).catch(
              (error: unknown) =>
                showToast(
                  error instanceof Error ? error.message : String(error),
                ),
            );
          },
        }
      : null,
    { tone: "info", transient: true },
  );
  return null;
}

/** Asks before removing a file something still uses. */
export function ConfirmRemove({
  path,
  uses,
  onClose,
  onRemove,
}: {
  path: string;
  uses: number;
  onClose(): void;
  onRemove(): void;
}) {
  const keep = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      title={`Remove ${fileName(path)}?`}
      onClose={onClose}
      initialFocus={keep}
    >
      <p className="media-confirm">
        {`This file has ${uses} ${uses === 1 ? "use" : "uses"} in the project. Removing it leaves existing clips and references offline until you undo.`}
      </p>
      <footer className="modal-actions">
        <button ref={keep} className="secondary-button" onClick={closeModal}>
          Keep file
        </button>
        <button
          className="secondary-button media-confirm-remove"
          onClick={() => {
            onClose();
            onRemove();
          }}
        >
          Remove
        </button>
      </footer>
    </Modal>
  );
}
