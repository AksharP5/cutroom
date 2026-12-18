import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { chromiumSocketPathFits } from "./ownedDirectories.ts";

function replaceOnce(
  source: string,
  before: string,
  after: string,
  file: string,
) {
  if (source.split(before).length !== 2)
    throw new Error(
      `Cutroom's Puppeteer launch hook no longer matches ${file}. Review the Puppeteer upgrade before exporting.`,
    );
  return source.replace(before, after);
}

export function registerPuppeteerLaunch(scratchDir?: string) {
  const version = "3.2.4";
  const manifest: unknown = JSON.parse(
    readFileSync(
      createRequire(import.meta.resolve("puppeteer-core")).resolve(
        "@puppeteer/browsers/package.json",
      ),
      "utf8",
    ),
  );
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("version" in manifest) ||
    manifest.version !== version
  ) {
    throw new Error(
      `Cutroom's render isolation requires @puppeteer/browsers ${version}.`,
    );
  }
  const browserCwd =
    scratchDir && !chromiumSocketPathFits(scratchDir) ? scratchDir : undefined;
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      // Puppeteer starts each Chromium in its own session. Keeping it in the worker's
      // process group lets a stopped export take its browsers with it, even when the
      // worker is killed before Puppeteer's exit handlers can run.
      if (url.endsWith("/@puppeteer/browsers/lib/launch.js")) {
        let source = replaceOnce(
          String(loaded.source),
          "opts.detached ??= process.platform !== 'win32';",
          "opts.detached ??= false;",
          url,
        );
        // Linux gives the browser a short name for the same on-disk scratch directory.
        if (browserCwd)
          source = replaceOnce(
            source,
            "            env,\n            stdio,\n        });",
            `            env: { ...env, TMPDIR: "/proc/self/cwd" },\n            cwd: ${JSON.stringify(browserCwd)},\n            stdio,\n        });`,
            url,
          );
        return { ...loaded, source };
      }
      return loaded;
    },
  });
}
