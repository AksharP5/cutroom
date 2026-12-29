import {
  closeSync,
  constants,
  openSync,
  statSync,
  renameSync,
  writeFileSync,
  chmodSync,
  unlinkSync,
  type PathLike,
  type Stats,
} from "node:fs";
import { pinnedDirectory } from "../../local/mediaImport";
import { sameFolder } from "./historyId";

export function matchesProjectFolder(dir: string, folder: Stats) {
  const now = statSync(dir, { throwIfNoEntry: false });
  return !!now && now.dev === folder.dev && sameFolder(now, folder);
}

export function pinProjectFolder(dir: string) {
  const fd =
    process.platform === "linux"
      ? openSync(
          dir,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        )
      : undefined;
  const path = fd === undefined ? dir : pinnedDirectory(dir, fd);
  let closed = false;
  const close = () => {
    if (!closed && fd !== undefined) closeSync(fd);
    closed = true;
  };
  try {
    const folder = statSync(path);
    const current = () => !closed && matchesProjectFolder(dir, folder);
    return { path, current, close };
  } catch (error) {
    close();
    throw error;
  }
}

export function guardedPublication(check: () => void) {
  return {
    writeFileSync,
    chmodSync,
    unlinkSync,
    renameSync(from: PathLike, to: PathLike) {
      check();
      renameSync(from, to);
    },
  };
}
