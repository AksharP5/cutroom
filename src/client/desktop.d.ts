import type { MediaImportProgress } from "../local/mediaImport";
import type { MediaImportResult } from "../shared/media";
import type { DesktopUpdateState } from "../desktop/updater";

declare global {
  interface Window {
    cutroomDesktop?: {
      importMedia(
        id: string,
        projectId: string,
        files: File[],
        progress: (event: MediaImportProgress) => void,
      ): Promise<MediaImportResult | null>;
      cancelMediaImport(projectId: string, id: string): Promise<void>;
      exportFile(path: string, action: "open" | "reveal"): Promise<void>;
      /** Shows a file or folder in the system's file manager. */
      reveal(path: string): Promise<void>;
      /** Says in a dialog why the window stays open. */
      closeHeld(reason: string): Promise<void>;
      updates?: {
        getState(): Promise<DesktopUpdateState>;
        setEnabled(enabled: boolean): Promise<DesktopUpdateState>;
        checkNow(): Promise<DesktopUpdateState>;
        restartToUpdate(): Promise<
          { ok: true } | { ok: false; reason: string }
        >;
        subscribe(listener: (state: DesktopUpdateState) => void): () => void;
      };
    };
  }
}
