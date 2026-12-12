import { HttpError } from "../../shared/errors";
import { exportChapters } from "../../shared/export";
import type { Timeline } from "../../shared/timeline/schema";
import { frameTime } from "../../shared/timeline/time";

export function chaptersText(
  timeline: Pick<Timeline, "markers" | "fps">,
  range: { start: number; end: number },
) {
  const { chapters, problem } = exportChapters(timeline, range);
  if (!chapters) throw new HttpError(400, problem);
  const pad = (n: number) => String(n).padStart(2, "0");
  return chapters
    .map(({ frame, name }) => {
      const seconds = Math.floor(frameTime(frame, timeline.fps));
      const minutes = Math.floor(seconds / 60);
      const clock =
        minutes < 60
          ? minutes
          : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}`;
      return `${clock}:${pad(seconds % 60)} ${name.replace(/[\r\n]+/g, " ")}\n`;
    })
    .join("");
}
