# HyperFrames source

Cutroom builds core, engine, lint, parsers, producer, share and studio-server from [HyperFrames v0.10.70](https://github.com/heygen-com/hyperframes/tree/207bc8dae54dc9e51a3846787afb14b8b9fb8eac). The source lives in `vendor/hyperframes` with its Apache-2.0 license. The published `hyperframes` CLI stays pinned separately for transcription and Library compatibility.

`bun install --frozen-lockfile` builds the packages after installing Cutroom. `bun run build:hyperframes` rebuilds them after a source edit. The build works in a temporary copy, uses the vendor lockfile, and packages the results in the same layout as the npm packages. Your last eight builds stay in `hyperframes-builds` in [Cutroom's cache folder](editing.md#export-storage), so another checkout of the same source copies a build instead of repeating it. Bun links the results in `vendor/@hyperframes` so both Bun and the Node render worker resolve the packages against Cutroom's dependencies.

The workspace manifests keep the published entry points, package metadata and runtime dependency ranges. They omit upstream scripts and development dependencies so Cutroom's install only pulls the build tools via the separate vendor workspace. The portable Linux package carries the built files and installs their runtime dependencies at packaging time.

## Update the source

1. Start with the upstream commit for the release you want. Copy updates into `vendor/hyperframes` using the upstream paths. Keep the seven packages, their build scripts, `.oxfmtrc.json` and the license. Omit upstream test suites and unrelated workspaces. Keep fixture modules the production TypeScript build includes.
2. Update `vendor/hyperframes/package.json` for the new source and refresh the vendor lockfile with `(cd vendor/hyperframes && bun install --lockfile-only)`. The root manifest is a reduced copy of upstream's build workspace. The core manifest omits test and font-generation dependencies because the published font data is tracked. The producer manifest omits the AWS Lambda development dependency because its entry point is excluded from the build.
3. Review Cutroom's source adaptations against the new build. Run `bun run build:hyperframes --update-manifests` to refresh the runtime workspace manifests, then `bun install` to refresh Cutroom's lockfile and build the packages.
4. Point Cutroom at the same release: the `hyperframes` version in `package.json`, `LIBRARY_RELEASE` in `src/server/library/registry.ts`, `COMMIT` in `tests/library-fixture.ts`, and the versions named in this file and `THIRD_PARTY_NOTICES.md`. `bun test tests/hyperframes-source.test.ts` fails when these disagree. Keep `linkedom` at the version upstream pins.
5. Record upstream's version of each vendored file with `bun scripts/record-hyperframes-source.ts <HyperFrames checkout>`, and redraw the Library's posters with `bun scripts/draw-library-posters.ts`. Keep only the posters of items the release added or changed.
6. Check the two pinned Puppeteer launch hooks in `src/server/hyperframes/puppeteerLaunch.ts`. Run Cutroom's type checks, Bun tests, browser tests and portable build. The package build type checks the browser runtime, so a name lost in a merge there stops the build. When importing unmodified upstream source, compare the result with the matching npm packages before applying Cutroom's source adaptations.

Keep upstream license and copyright notices. Mark every upstream file Cutroom edits with a prominent change notice. For package manifests, use `x-cutroom-modified`.

Change engine and producer behaviour in their vendored source too. When the change needs Cutroom code, such as its ramp audio, add a member to `RenderHost` in `vendor/hyperframes/packages/engine/src/services/renderHost.ts` and have the engine call it; vendored code never imports Cutroom. `registerRenderIsolation` sets the host as it registers its hooks, through the `@hyperframes/engine/render-host` entry point, which is the module the engine itself imports. A member that needs the engine imports its Cutroom module when first called.

Change the browser runtime in `vendor/hyperframes/packages/core/src` and run `bun run build:hyperframes`.
