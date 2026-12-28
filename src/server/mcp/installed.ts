import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { managedInstall } from "../../../scripts/install";

const PackageSchema = z.object({ version: z.string() });
const ownRoot = resolve(import.meta.dir, "../../..");
// Read once: a later update removes the version this process came from.
const install = managedInstall(ownRoot);

/** The installed version by its own folder, since `current` can move on while this process runs. */
export const installedApp = async () =>
  appAt(await realpath(install?.root ?? ownRoot));

/** What runs the version in `root`. */
export async function appAt(root: string) {
  const { version } = PackageSchema.parse(
    JSON.parse(await readFile(join(root, "package.json"), "utf8")),
  );
  const runtimeBin = managedInstall(root) && resolve(root, "../runtime/bin");
  return {
    root,
    version,
    runtimeBin,
    env: runtimeBin
      ? process.env
      : { ...process.env, CUTROOM_BUN_PATH: process.execPath },
  };
}
