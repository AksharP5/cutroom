import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserExecutable } from "../../src/server/hyperframes/render.ts";

// Each Chromium the export starts writes its requests to a net log in the given folder.
const logs = process.env.CUTROOM_TEST_NET_LOGS!;
const chrome = join(logs, "chrome");
await writeFile(
  chrome,
  `#!/bin/sh\nexec "${browserExecutable()}" --log-net-log="${logs}/$$.json" "$@"\n`,
);
await chmod(chrome, 0o755);
process.env.HYPERFRAMES_BROWSER_PATH = chrome;
process.env.PRODUCER_HEADLESS_SHELL_PATH = chrome;

await import("../../src/server/hyperframes/renderWorker.ts");
