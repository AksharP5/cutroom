import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { ArrowUp, File, Folder, FolderOpen } from "@phosphor-icons/react";
import { z } from "zod";
import { api } from "../api";
import { listStep } from "../home";
import { focusByKeyboard } from "../keymap";
import { closeModal, Modal } from "./Modal";

const directorySchema = z.object({
  path: z.string(),
  parent: z.string(),
  entries: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      directory: z.boolean(),
      size: z.number(),
    }),
  ),
});
type FolderRequest = { path: string };
type FolderResult = { request: FolderRequest } & (
  | { status: "ready"; directory: z.infer<typeof directorySchema> }
  | { status: "failed"; message: string }
);

const rowsPerPage = 64;
const titles = {
  file: "Attach a file",
  directory: "Open a project folder",
} as const;
const actions = {
  file: "Attach file",
  directory: "Open this folder",
} as const;

function navigateFiles(event: KeyboardEvent<HTMLDivElement>) {
  const row = event.target;
  if (
    !(row instanceof HTMLButtonElement) ||
    event.key === "Tab" ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  )
    return;
  const list = event.currentTarget;
  if (event.key === "Enter" || event.key === " ") {
    const box = row.getBoundingClientRect();
    const view = list.getBoundingClientRect();
    if (box.bottom <= view.top || box.top >= view.bottom) {
      event.preventDefault();
      row.scrollIntoView({ block: "nearest" });
    }
    return;
  }
  const rows = [...list.querySelectorAll("button")];
  const index = rows.indexOf(row);
  let next = listStep(event.key, index, rows.length);
  if (event.key === "PageDown" || event.key === "PageUp") {
    const step = Math.max(
      1,
      Math.floor(list.clientHeight / row.offsetHeight) - 1,
    );
    next =
      event.key === "PageDown"
        ? Math.min(index + step, rows.length - 1)
        : Math.max(index - step, 0);
  }
  if (next === null) return;
  event.preventDefault();
  focusByKeyboard(rows[next]);
  rows[next].scrollIntoView({ block: "nearest" });
}

export function FileDialog({
  initialPath,
  kind,
  title = titles[kind],
  action = actions[kind],
  onSelect,
  onClose,
}: {
  initialPath: string;
  kind: "file" | "directory";
  title?: string;
  action?: string;
  onSelect: (path: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const pathField = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const [request, setRequest] = useState<FolderRequest>({ path: initialPath });
  const [result, setResult] = useState<FolderResult | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each Go starts a fresh read, even when retrying the same path.
  const current = result?.request === request ? result : null;
  const directory = current?.status === "ready" ? current.directory : null;
  const path = directory?.path ?? request.path;
  const input = draft ?? path;
  const editing = input !== path;
  const entries = editing ? undefined : directory?.entries;
  const pages = [];
  if (entries) {
    for (let i = 0; i < entries.length; i += rowsPerPage)
      pages.push(entries.slice(i, i + rowsPerPage));
  }
  const choice =
    directory && !editing
      ? kind === "directory"
        ? directory.path
        : selected
      : null;

  async function choose(path: string) {
    setOpening(true);
    setError(null);
    try {
      await onSelect(path);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpening(false);
    }
  }

  useEffect(() => {
    if (!error) return;
    if (kind === "file") {
      focusByKeyboard(confirm.current);
      return;
    }
    const field = pathField.current;
    if (!field) return;
    field.focus();
    field.scrollLeft = field.scrollWidth;
  }, [error, kind]);

  function browse(path: string) {
    setError(null);
    setDraft(null);
    setSelected(null);
    setRequest({ path });
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const query = new URLSearchParams({ path: request.path, kind });
    void api(`/browse?${query}`, directorySchema, { signal })
      .then((directory) => {
        if (!signal.aborted) setResult({ status: "ready", request, directory });
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setResult({
            status: "failed",
            request,
            message: error instanceof Error ? error.message : String(error),
          });
      });
    return () => controller.abort();
  }, [request, kind]);

  return (
    <Modal title={title} onClose={onClose} wide initialFocus={pathField}>
      <form
        className="file-location"
        inert={opening}
        onSubmit={(event) => {
          event.preventDefault();
          browse(input);
        }}
      >
        <button
          className="icon-button"
          type="button"
          aria-label="Parent folder"
          data-tip="Parent folder"
          disabled={
            editing || !directory || directory.path === directory.parent
          }
          onClick={() => directory && browse(directory.parent)}
        >
          <ArrowUp />
        </button>
        <input
          ref={pathField}
          aria-label="Folder path"
          value={input}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setError(null);
            setDraft(event.target.value);
            setSelected(null);
          }}
        />
        <button className={editing ? "primary-button" : "secondary-button"}>
          Go
        </button>
      </form>
      <div
        className="file-list"
        role="group"
        aria-label="Files and folders"
        aria-busy={!current || opening}
        inert={opening}
        onFocus={(event) => {
          const row = event.target;
          if (!(row instanceof HTMLButtonElement) || row.tabIndex === 0) return;
          // Move the list's only Tab stop without rendering thousands of files per key.
          const previous = event.currentTarget.querySelector<HTMLButtonElement>(
            'button[tabindex="0"]',
          );
          if (previous) previous.tabIndex = -1;
          row.tabIndex = 0;
        }}
        onKeyDown={navigateFiles}
      >
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        {editing ? (
          <p className="quiet-message">Press Enter to browse this folder.</p>
        ) : !current ? (
          <p className="quiet-message">Reading folder…</p>
        ) : current.status === "failed" ? (
          <p className="inline-error" role="alert">
            {current.message}
          </p>
        ) : entries?.length === 0 ? (
          <p className="quiet-message">
            {kind === "directory" ? "No subfolders." : "This folder is empty."}
          </p>
        ) : null}
        {pages.map((rows) => (
          <div
            key={rows[0].path}
            className="file-page"
            style={{ "--rows": rows.length }}
          >
            {rows.map((entry) => (
              <button
                key={entry.path}
                tabIndex={entry === entries?.[0] ? 0 : -1}
                aria-pressed={
                  entry.directory ? undefined : selected === entry.path
                }
                className={`file-row ${selected === entry.path ? "selected" : ""}`}
                onClick={(event) => {
                  if (!entry.directory) return setSelected(entry.path);
                  browse(entry.path);
                  if (event.detail === 0) focusByKeyboard(pathField.current);
                }}
                onDoubleClick={() =>
                  !entry.directory && void choose(entry.path)
                }
              >
                {entry.directory ? <Folder size={18} /> : <File size={18} />}
                <span>{entry.name}</span>
                {!entry.directory && (
                  <small>
                    {entry.size < 1_000_000
                      ? `${Math.round(entry.size / 1000)} KB`
                      : `${(entry.size / 1_000_000).toFixed(1)} MB`}
                  </small>
                )}
              </button>
            ))}
          </div>
        ))}
      </div>
      <footer className="modal-actions">
        {opening && (
          <span className="quiet-label" role="status">
            {kind === "file" ? "Attaching…" : "Opening…"}
          </span>
        )}
        <button className="secondary-button" onClick={closeModal}>
          Cancel
        </button>
        <button
          className="primary-button"
          ref={confirm}
          disabled={!choice || opening}
          onClick={() => choice && void choose(choice)}
        >
          <FolderOpen />
          {action}
        </button>
      </footer>
    </Modal>
  );
}
