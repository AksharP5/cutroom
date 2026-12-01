import { usePreparation } from "../edit/preparation";

/** Footage being prepared, as the status bar shows other running work: quietly, with how far. */
export function PreparationStatus() {
  const progress = usePreparation((state) => state.progress);
  const [first] = progress;
  if (!first) return null;
  const [path, made] = first;
  const more = progress.size - 1;
  return (
    <span className="status-preparing" title={path}>
      Preparing {path.split("/").at(-1)} {Math.floor(made * 100)}%
      {more > 0 && ` and ${more} more`}
    </span>
  );
}
