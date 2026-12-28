import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { IpcRendererEvent } from "electron";
import type { MediaImportProgress } from "../local/mediaImport";
import type { MediaImportResult } from "../shared/media";
import type { DesktopUpdateState, RestartResult } from "./updater";

contextBridge.exposeInMainWorld("cutroomDesktop", {
  gpuCompositing: (["0", "1"] as const).find((flag) =>
    process.argv.includes(`--cutroom-gpu=${flag}`),
  ),
  async importMedia(
    id: string,
    projectId: string,
    files: File[],
    progress: (event: MediaImportProgress) => void,
  ): Promise<MediaImportResult | null> {
    const paths = files.map((file) => webUtils.getPathForFile(file));
    if (paths.some((path) => !path))
      throw new Error("Choose files from this computer.");
    const onProgress = (
      _event: IpcRendererEvent,
      requestId: string,
      update: MediaImportProgress,
    ) => {
      if (requestId === id) progress(update);
    };
    ipcRenderer.on("cutroom:import-progress", onProgress);
    try {
      return await ipcRenderer.invoke("cutroom:import-media", {
        id,
        projectId,
        paths,
      });
    } finally {
      ipcRenderer.removeListener("cutroom:import-progress", onProgress);
    }
  },
  cancelMediaImport: (projectId: string, id: string): Promise<void> =>
    ipcRenderer.invoke("cutroom:cancel-import", { projectId, id }),
  exportFile: (path: string, action: "open" | "reveal"): Promise<void> =>
    ipcRenderer.invoke("cutroom:export-file", { path, action }),
  reveal: (path: string): Promise<void> =>
    ipcRenderer.invoke("cutroom:reveal", path),
  closeHeld: (reason: string): Promise<void> =>
    ipcRenderer.invoke("cutroom:close-held", reason),
  updates: {
    getState: (): Promise<DesktopUpdateState> =>
      ipcRenderer.invoke("cutroom:update-state"),
    setEnabled: (enabled: boolean): Promise<DesktopUpdateState> =>
      ipcRenderer.invoke("cutroom:update-set-enabled", enabled),
    checkNow: (): Promise<DesktopUpdateState> =>
      ipcRenderer.invoke("cutroom:update-check"),
    restartToUpdate: (): Promise<RestartResult> =>
      ipcRenderer.invoke("cutroom:update-restart"),
    subscribe(listener: (state: DesktopUpdateState) => void): () => void {
      const onChange = (
        _event: IpcRendererEvent,
        state: DesktopUpdateState,
      ) => {
        listener(state);
      };
      ipcRenderer.on("cutroom:update-changed", onChange);
      return () => {
        ipcRenderer.removeListener("cutroom:update-changed", onChange);
      };
    },
  },
});
