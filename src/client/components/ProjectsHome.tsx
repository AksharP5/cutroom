import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Clock, FilmStrip, FolderOpen, Plus } from "@phosphor-icons/react";
import { create } from "zustand";
import { z } from "zod";
import {
  DuplicateJobSchema,
  HomeExportsSchema,
  ProjectSummarySchema,
} from "../../shared/project";
import type {
  DuplicateJob,
  HomeExports,
  Project,
  ProjectSummary,
} from "../../shared/project";
import { api, json } from "../api";
import type { EventStream } from "../eventStream";
import {
  durationLabel,
  editedLabel,
  gridStep,
  homePath,
  posterUrl,
} from "../home";
import { showToast } from "../workspace";
import { openContextMenu, revealRows } from "./ContextMenu";
import "./home.css";

// Only the tiles whose progress changed need to render again.
const useHomeExports = create<HomeExports>(() => ({}));

export function followHomeExports(home: EventStream) {
  const clear = () => useHomeExports.setState({}, true);
  home.listen("exports", ({ data }) => {
    useHomeExports.setState(HomeExportsSchema.parse(JSON.parse(data)), true);
  });
  home.listen("dropped", clear);
  return clear;
}

/** A capture still rendering must not hold a connection the editor needs once its tile is gone. */
const cancelWhenRemoved = (image: HTMLImageElement) => () =>
  image.removeAttribute("src");

/** The name being typed over a tile's name. Enter or leaving the field saves it; Esc keeps the old one. */
function RenameField({
  project,
  onRename,
  onDone,
}: {
  project: Project;
  onRename: (name: string) => Promise<void>;
  onDone: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [initialName] = useState(project.name);
  const [value, setValue] = useState(initialName);
  const [saving, setSaving] = useState(false);
  const ended = useRef(false);
  useLayoutEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const finish = async (save: boolean) => {
    if (ended.current || saving) return;
    const name = value.trim();
    if (!save || !name || name === initialName || name === project.name) {
      ended.current = true;
      onDone();
      return;
    }
    setSaving(true);
    try {
      await onRename(name);
      ended.current = true;
      onDone();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
      field.current?.focus();
    } finally {
      setSaving(false);
    }
  };
  return (
    <input
      ref={field}
      className="home-name home-rename"
      aria-label="Project name"
      maxLength={120}
      value={value}
      readOnly={saving}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => void finish(true)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          void finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void finish(false);
        }
      }}
    />
  );
}

const DuplicatesSchema = z.object({ jobs: z.array(DuplicateJobSchema) });
const failed = (error: unknown) =>
  showToast(error instanceof Error ? error.message : String(error));
const copying = (job: DuplicateJob) =>
  ["queued", "running", "cancelling"].includes(job.state.status);

/** A copy still being made: its name and how far the copy has got, with Cancel as import has. */
function DuplicateTile({
  job,
  onCancel,
}: {
  job: DuplicateJob;
  onCancel: () => void;
}) {
  const { status, progress } = job.state;
  const percent = Math.floor(progress * 100);
  return (
    <div className="home-duplicate">
      <span className="home-well">
        <span className="home-frame" />
      </span>
      <span className="home-title">
        <span className="home-name">{job.name}</span>
        <span className="home-path">
          <span role="status">
            {status === "cancelling"
              ? "Cancelling"
              : percent > 0 && percent < 100
                ? `Copying ${percent}%`
                : "Duplicating"}
          </span>
          {status === "running" && (
            <button className="text-button" onClick={onCancel}>
              Cancel
            </button>
          )}
        </span>
      </span>
    </div>
  );
}

function ProjectActivity({
  id,
  project,
  now,
}: {
  id: string;
  project: Project;
  now: number;
}) {
  const progress = useHomeExports((jobs) => jobs[project.id]);
  if (progress === undefined) {
    return (
      <time className="home-edited" id={id} dateTime={project.updatedAt}>
        {editedLabel(project.updatedAt, now)}
      </time>
    );
  }
  if (progress === "queued") {
    return (
      <span className="home-export" id={id}>
        <Clock size={14} aria-hidden />
        Export queued
      </span>
    );
  }
  return (
    <span className="home-export home-export-active" id={id}>
      <span
        aria-hidden
        className="home-export-meter"
        style={{
          backgroundImage: `conic-gradient(currentColor ${progress}%, transparent 0)`,
        }}
      />
      {progress ? `Exporting ${progress}%` : "Exporting"}
    </span>
  );
}

/** One project: its poster frame over its name, length and last edit. */
function ProjectTile({
  project,
  now,
  tabbable,
  showPath,
  onFocus,
  onOpen,
  onReopen,
  onRename,
  onDuplicate,
  onRemove,
}: {
  project: Project;
  now: number;
  tabbable: boolean;
  /** Shown only when another project in the list shares the exact same name. */
  showPath: boolean;
  onFocus: () => void;
  onOpen: () => void;
  onReopen: () => void;
  onRename: (name: string) => Promise<void>;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  const name = useId();
  const meta = useId();
  const [renaming, setRenaming] = useState(false);
  const tile = useRef<HTMLElement>(null);
  // Focus returns to the tile once it is a button again; the field it replaces took focus with it.
  const refocus = useRef(false);
  useEffect(() => {
    if (renaming || !refocus.current) return;
    refocus.current = false;
    tile.current?.focus();
  }, [renaming]);
  // Compositions are read and frames rendered only for tiles that have been on screen.
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = tile.current;
    if (!element || seen) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setSeen(true);
      },
      { rootMargin: "200px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [seen]);

  const [summary, setSummary] = useState<ProjectSummary | null>(null);
  const [unreadable, setUnreadable] = useState("");
  const [posterState, setPoster] = useState<"pending" | "ready" | "missing">(
    "pending",
  );
  const summarized = useRef("");
  useEffect(() => {
    // Each refresh of the list asks again until the summary of the latest edit is read.
    if (!seen || summarized.current === project.updatedAt) return;
    const closing = new AbortController();
    void api(`/projects/${project.id}/summary`, ProjectSummarySchema, {
      signal: closing.signal,
    })
      .then((value) => {
        summarized.current = project.updatedAt;
        setSummary(value);
        setUnreadable("");
      })
      .catch((error: unknown) => {
        if (closing.signal.aborted) return;
        setSummary(null);
        setUnreadable(error instanceof Error ? error.message : String(error));
      });
    return () => closing.abort();
  }, [seen, project]);

  const empty = summary?.duration === 0;
  const open = unreadable ? onReopen : onOpen;
  const poster = unreadable
    ? "missing"
    : empty
      ? "empty"
      : seen
        ? posterState
        : undefined;
  const contents = (
    <>
      <span className="home-well">
        <span
          className="home-frame"
          style={
            summary
              ? {
                  // A frame taller than the well is narrowed until it fits.
                  width: `${Math.min(1, (summary.width * 9) / (summary.height * 16)) * 100}%`,
                  aspectRatio: `${summary.width} / ${summary.height}`,
                }
              : undefined
          }
        >
          {summary && !empty && (
            <img
              ref={cancelWhenRemoved}
              src={posterUrl(project, summary)}
              alt=""
              draggable={false}
              onLoad={() => setPoster("ready")}
              onError={() => setPoster("missing")}
            />
          )}
        </span>
        {empty && <FilmStrip className="home-blank" aria-hidden />}
      </span>
      <span className="home-title">
        {renaming ? (
          <RenameField
            project={project}
            onRename={onRename}
            onDone={() => {
              refocus.current = true;
              setRenaming(false);
            }}
          />
        ) : (
          <span className="home-name" id={name}>
            {project.name}
          </span>
        )}
        {unreadable ? (
          <span className="home-unreadable" title={unreadable}>
            {unreadable}
          </span>
        ) : (
          <>
            <span className="home-meta">
              <span className="home-length mono">
                {!!summary?.duration && durationLabel(summary.duration)}
              </span>
              <ProjectActivity id={meta} project={project} now={now} />
            </span>
            {showPath && (
              <span className="home-path">{homePath(project.path)}</span>
            )}
          </>
        )}
      </span>
    </>
  );
  // A field cannot sit inside a button, so the tile stops being one while its name is typed.
  if (renaming)
    return (
      <div
        ref={(element) => {
          tile.current = element;
        }}
        className="home-project"
        data-poster={poster}
        data-selected={tabbable || undefined}
        data-renaming
      >
        {contents}
      </div>
    );
  return (
    <button
      ref={(element) => {
        tile.current = element;
      }}
      className="home-project"
      data-project={project.id}
      title={project.path}
      aria-labelledby={name}
      aria-describedby={meta}
      tabIndex={tabbable ? 0 : -1}
      data-selected={tabbable || undefined}
      data-poster={poster}
      onFocus={onFocus}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key !== "F2" || event.altKey || event.ctrlKey) return;
        event.preventDefault();
        setRenaming(true);
      }}
      onContextMenu={(event) =>
        openContextMenu(
          event,
          project.name,
          [
            { label: "Open", run: open },
            "separator",
            { label: "Rename", keys: "F2", run: () => setRenaming(true) },
            { label: "Duplicate", run: onDuplicate },
            ...revealRows(project.path),
            "separator",
            { label: "Remove from list", run: onRemove },
          ],
          event.currentTarget,
        )
      }
    >
      {contents}
    </button>
  );
}

/** Home once a project exists: one row per project, most recently edited first. */
export function ProjectsHome({
  projects: latest,
  initialProjectId,
  onOpen,
  onReopen,
  onCreate,
  onImport,
  onRename,
  onDuplicated,
  onRemove,
}: {
  projects: Project[];
  /** The project just left, selected again so Enter returns to it. */
  initialProjectId: string | null;
  onOpen: (project: Project) => void;
  /** Opens a project this page could not read, whose folder may be gone. */
  onReopen: (project: Project) => void;
  onCreate: () => void;
  onImport: () => void;
  onRename: (project: Project, name: string) => Promise<void>;
  /** A copy is on the list; resolves once the list shows it. */
  onDuplicated: () => Promise<unknown>;
  /** Resolves true once the project has left the list. */
  onRemove: (project: Project) => Promise<boolean>;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(tick);
  }, []);

  // Clicking back into the window reads the list again. The tile pressed stays put until the click
  // ends, so it opens that project.
  const [pressed, setPressed] = useState<Project[] | null>(null);
  const projects = pressed ?? latest;
  useEffect(() => {
    if (!pressed) return;
    const release = () => requestAnimationFrame(() => setPressed(null));
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [pressed]);

  // One row is in the tab order; arrow keys move between rows.
  const grid = useRef<HTMLUListElement>(null);
  const [active, setActive] = useState<string>();
  const tabbable = projects.some((project) => project.id === active)
    ? active
    : projects[0]?.id;
  // The project just left, or else the most recent one, is one Enter away.
  useEffect(() => {
    const last = `[data-project="${CSS.escape(initialProjectId ?? "")}"]`;
    const tile =
      grid.current?.querySelector<HTMLElement>(last) ??
      grid.current?.querySelector("button");
    tile?.focus({ focusVisible: false });
  }, []);
  // A removed tile hands focus to the one that takes its place.
  const refocus = useRef<number | null>(null);
  // A new copy takes the selection, as a duplicated clip does.
  const select = useRef<string | null>(null);
  useEffect(() => {
    const copy = select.current;
    select.current = null;
    if (copy)
      grid.current
        ?.querySelector<HTMLElement>(`[data-project="${copy}"]`)
        ?.focus();
    const index = refocus.current;
    if (index === null) return;
    refocus.current = null;
    const tiles = grid.current?.querySelectorAll<HTMLElement>(".home-project");
    tiles?.[Math.min(index, tiles.length - 1)]?.focus();
  }, [projects]);

  // Copies in progress, including ones an agent started. Polled only while one is running.
  const [duplicates, setDuplicates] = useState<DuplicateJob[]>([]);
  const watching = useRef(new Set<string>());
  const poll = useCallback(async () => {
    const { jobs } = await api("/duplicates", DuplicatesSchema);
    for (const job of jobs) {
      if (copying(job)) {
        watching.current.add(job.id);
        continue;
      }
      if (!watching.current.has(job.id)) continue;
      if (job.state.status === "failed") showToast(job.state.error);
      if (job.state.status === "done") {
        select.current = job.projectId ?? null;
        await onDuplicated();
      }
      watching.current.delete(job.id);
    }
    setDuplicates(jobs.filter(copying));
  }, [onDuplicated]);
  useEffect(() => void poll().catch(failed), [poll]);
  useEffect(() => {
    if (!duplicates.length) return;
    // A poll that fails is asked again: the copy goes on without this page.
    const timer = setTimeout(
      () => void poll().catch(() => setDuplicates((current) => [...current])),
      200,
    );
    return () => clearTimeout(timer);
  }, [duplicates, poll]);
  const duplicate = (project: Project) =>
    void api(
      `/projects/${encodeURIComponent(project.id)}/duplicate`,
      DuplicateJobSchema,
      json("POST"),
    )
      .then((job) => {
        watching.current.add(job.id);
        // A poll can list the copy before this answer arrives.
        setDuplicates((current) =>
          current.some(({ id }) => id === job.id) ? current : [...current, job],
        );
      })
      .catch(failed);
  const cancel = (job: DuplicateJob) =>
    void api(
      `/duplicates/${encodeURIComponent(job.id)}/cancel`,
      DuplicateJobSchema,
      json("POST"),
    )
      .then((next) =>
        setDuplicates((current) =>
          current.map((item) => (item.id === next.id ? next : item)),
        ),
      )
      .catch(failed);

  const nameCounts = new Map<string, number>();
  for (const project of projects)
    nameCounts.set(project.name, (nameCounts.get(project.name) ?? 0) + 1);

  return (
    <main className="home">
      <header className="home-head">
        <h1>Projects</h1>
        <div className="home-actions">
          <button className="secondary-button" onClick={onImport}>
            <FolderOpen />
            Open folder
          </button>
          <button className="primary-button" onClick={onCreate}>
            <Plus />
            New project
          </button>
        </div>
      </header>
      <ul
        ref={grid}
        className="home-list"
        aria-label="Projects"
        onPointerDown={() => setPressed(latest)}
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          const tiles = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
              ".home-project",
            ),
          ];
          const index = tiles.findIndex((tile) => tile === event.target);
          if (index < 0) return;
          const columns = getComputedStyle(
            event.currentTarget,
          ).gridTemplateColumns.split(" ").length;
          const next = gridStep(event.key, index, tiles.length, columns);
          if (next === null) return;
          event.preventDefault();
          tiles[next]?.focus();
        }}
      >
        {duplicates.map((job) => (
          <li key={job.id}>
            <DuplicateTile job={job} onCancel={() => cancel(job)} />
          </li>
        ))}
        {projects.map((project, index) => (
          <li key={project.id}>
            <ProjectTile
              project={project}
              now={now}
              tabbable={project.id === tabbable}
              showPath={(nameCounts.get(project.name) ?? 0) > 1}
              onFocus={() => setActive(project.id)}
              onOpen={() => onOpen(project)}
              onReopen={() => onReopen(project)}
              onRename={(name) => onRename(project, name)}
              onDuplicate={() => duplicate(project)}
              onRemove={() => {
                refocus.current = index;
                void onRemove(project).then((removed) => {
                  if (!removed) refocus.current = null;
                });
              }}
            />
          </li>
        ))}
      </ul>
    </main>
  );
}
