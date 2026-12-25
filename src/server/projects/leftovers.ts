import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { MATTES_FOLDER } from "../../shared/matte";
import type { Project } from "../../shared/project";
import { mediaCacheFolder } from "../media/cacheKeys";
import { sweepPackage } from "../resolve/export";
import { RANDOM_NAME, sweepUnfinished, unfinishedName } from "../unfinished";
import { projectStatePath, unavailableProjectFile } from "./path";

const scratch = unfinishedName("\\.media-", RANDOM_NAME);
const unfinished: [folder: string, name: RegExp][] = [
  [mediaCacheFolder("probe"), scratch],
  [mediaCacheFolder("thumbnail"), scratch],
  [mediaCacheFolder("proxy"), scratch],
  [mediaCacheFolder("proxy"), unfinishedName("\\.pieces-", "[\\da-f]{64}")],
  [".cutroom/cache/loudness", unfinishedName("\\.work-", RANDOM_NAME)],
  [
    MATTES_FOLDER,
    unfinishedName(
      "\\.",
      "[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}\\.part\\.mp4",
    ),
  ],
];

/** Clears what media jobs and Resolve exports had not finished when their Cutroom ended. */
export async function sweepLeftovers(project: Pick<Project, "path">) {
  const inside = async (
    folder: string,
    sweep: (directory: string) => Promise<unknown>,
  ) => {
    try {
      await sweep(await projectStatePath(project, folder));
    } catch (error) {
      if (!unavailableProjectFile(error))
        console.warn(
          `Could not clear unfinished files in ${join(project.path, folder)}:`,
          error,
        );
    }
  };
  for (const [folder, name] of unfinished)
    await inside(folder, (directory) => sweepUnfinished(directory, name));
  await inside("renders", async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true }))
      if (entry.isDirectory()) await sweepPackage(join(directory, entry.name));
  });
}
