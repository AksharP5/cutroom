import type { Project, ProjectSummary } from "../shared/project";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "2 h ago" through the first week, then the date, with its year once that differs. */
export function editedLabel(edited: string, now: number): string {
  const time = Date.parse(edited);
  const age = now - time;
  if (age < MINUTE) return "Just now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)} min ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)} h ago`;
  if (age < 7 * DAY) return `${Math.floor(age / DAY)} d ago`;
  const date = new Date(time);
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== new Date(now).getFullYear() && {
      year: "numeric",
    }),
  });
}

/** A project's folder with the home folder written as `~`, as a shell would show it. */
export const homePath = (path: string) =>
  path.replace(
    /^(\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[/\\]|$)/,
    "~",
  );

/** `0:12`, `21:05`, `1:02:34`: whole seconds, hours only when there are any. */
export function durationLabel(seconds: number): string {
  const total = Math.round(seconds);
  const pad = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours
    ? `${hours}:${pad(minutes)}:${pad(total % 60)}`
    : `${minutes}:${pad(total % 60)}`;
}

/**
 * The frame a third of the way in, past a cold open's black or title, from the server's cached
 * frame capture. `edited` only makes the browser ask again after an edit; the server keys its cache on
 * the project's content.
 */
export function posterUrl(
  project: Pick<Project, "id" | "updatedAt">,
  { duration }: Pick<ProjectSummary, "duration">,
): string {
  const params = new URLSearchParams({
    t: (duration / 3).toFixed(2),
    format: "jpeg",
    output: "source",
    edited: project.updatedAt,
  });
  return `/api/projects/${encodeURIComponent(project.id)}/thumbnail/index.html?${params}`;
}

/** Where an arrow, Home or End key moves focus in a list of `count` rows; null when it stays. */
export function listStep(
  key: string,
  index: number,
  count: number,
): number | null {
  switch (key) {
    case "ArrowUp":
    case "ArrowLeft":
      return index > 0 ? index - 1 : null;
    case "ArrowDown":
    case "ArrowRight":
      return index < count - 1 ? index + 1 : null;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** The same in a grid of `columns`, where Up and Down keep the column. */
export function gridStep(
  key: string,
  index: number,
  count: number,
  columns: number,
): number | null {
  const within = (next: number) => (next >= 0 && next < count ? next : null);
  switch (key) {
    case "ArrowLeft":
      return within(index - 1);
    case "ArrowRight":
      return within(index + 1);
    case "ArrowUp":
      return within(index - columns);
    case "ArrowDown":
      // From a row over a short last one, Down lands on its last tile.
      return Math.floor(index / columns) < Math.floor((count - 1) / columns)
        ? Math.min(index + columns, count - 1)
        : null;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
