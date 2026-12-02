import { createStore } from "zustand/vanilla";

type ProgrammeViewport = {
  from: number;
  to: number;
  fitted: boolean;
  zooming: boolean;
};

export const programmeViewport = createStore<ProgrammeViewport | null>(
  () => null,
);

export function publishProgrammeViewport(next: ProgrammeViewport): void {
  const previous = programmeViewport.getState();
  if (
    previous?.from === next.from &&
    previous.to === next.to &&
    previous.fitted === next.fitted
  )
    return;
  programmeViewport.setState(next, true);
}
