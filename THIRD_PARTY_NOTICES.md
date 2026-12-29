# Third-party notices

Cutroom's original code is MIT-licensed. Dependencies retain their own licenses; this file does not relicense them.

## HyperFrames

Cutroom vendors seven packages from [HyperFrames v0.10.72](https://github.com/heygen-com/hyperframes/tree/v0.10.72), copyright 2026 HeyGen, Inc., under Apache-2.0. The source and its license are in [vendor/hyperframes](vendor/hyperframes). The packaged app includes the build output under [licenses/HYPERFRAMES.txt](licenses/HYPERFRAMES.txt). The separate `hyperframes` CLI stays pinned to the published 0.10.72 package.

Cutroom trims the source workspace to its build dependencies and carries the adaptations below in the vendored source. See the [source and update notes](docs/hyperframes.md) for the affected source manifests and the build procedure.

Cutroom modified the vendored HyperFrames audio mixer and FFmpeg input options to stage embedded audio in the mix's scratch directory. This covers both direct and browser-rendered exports. The related [upstream change](https://github.com/heygen-com/hyperframes/commit/c7b6c71f9c2bd1fffd8e514a079e19e0dc77fb23) stages sources during browser probing.
Cutroom modified the vendored audio automation scheduler to hold the first point until its authored time before a linear ramp.
Cutroom modified the vendored audio automation and mixer so audio cuts, scrubbing and PCM export use the same adaptive sampling for volume curves.
Cutroom modified the vendored audio probe, mixer, audio FX and volume envelope to prepare and process 24-bit sources as 24-bit PCM when the clip fits one whole-file read.
Cutroom modified the vendored audio mixer to place tracks on the 48 kHz sample grid, read local audio to the sample with a short decode preroll, and let Cutroom supply ramped sound from its prepared ramp runs. Cutroom added `engine/src/services/renderHost.ts`, through which it hands the engine these parts of a render.
Cutroom modified the vendored frame capture, parallel capture coordinator and browser manager so its render host can confine each capture page to the render's file server, draw adjustment layers before a frame is captured, map capture indices to the frames a marked export draws, and add capture browser flags.
Cutroom modified the vendored video frame extractor so its render host can plan the source pictures each clip draws and decode each one once, match the SDR colours Chrome draws, keep full chroma in intermediate JPEG frames, cache a marked export's frames under the project's own file, and prune the extraction cache itself.
Cutroom modified the vendored runtime's initialization to expose the adapter discovery a scene swap runs, so its live preview can add an animated title in place. A scene swap also draws the new scene at the shown time before the scene's scripts wait on fonts. The runtime checks that playback is still current before requesting a whole file to decode its audio. A Play from where nothing has played yet waits for the media there to have data before its clock starts.
Cutroom modified the vendored runtime's media preload and proxy handling so editing proxies follow the preload window, are requested without a size box, skip media its footage pipeline parked or loaded for edit edge previews, and leave audio elements on Cutroom's own sound routes. Passed clips always release their buffered media.
Cutroom modified the vendored runtime's initialization, media timing and window declarations so adjacent cuts from one WAV can share a playback element without changing the editable clips.
Cutroom adapted the vendored runtime's [start resolver fix](https://github.com/heygen-com/hyperframes/commit/06e658d6b). Caller fallbacks stay outside cached starts, and references to an element with an implicit start use its scene's local zero.
Cutroom modified the vendored runtime's native video seek to release canvas backing pixels when it removes a held picture. Its media sync leaves a capture page's held sound unloaded and unseeked, since the export mixes sound from the files. When adjacent cuts share one playback element and the playhead follows it, media sync leaves that element at its authored rate, since it cannot drift from the playhead.
Cutroom modified the vendored runtime's Play, Pause, paused seek and media metadata handling to find nearby clips through the clip index its media sync already keeps. Changes to looping invalidate that index. A paused metadata event that moves no clip decides visibility again only for clips a script or a crossed edge could change.
Cutroom modified the vendored Studio server's preview proxy copy lock (`proxyLock.ts`) and proxy cache handoff (`proxyTranscoder.ts`, `servedFiles.ts`) so open preview streams release the handoff hold once `serveWhileOpen` tracks the stream and protect the entry just served from its own cache sweep.
Cutroom modified the vendored runtime's duration inference and media discovery to read page animations and the composition length once per pass, and to give a looping clip its whole window. Its CSS adapter also seeks a hidden animation to the microsecond instead of the millisecond, seeks `::before` and `::after` animations on their element's clip time, and seeks an animation that starts when a selector begins matching mid-composition on its clip time too.
Cutroom modified the vendored runtime's colour grading to skip parked media, regrade one clip per draft, redraw a playing video once per frame, and read a captured video's opacity from the video. Cutroom adapted the [upstream visibility check](https://github.com/heygen-com/hyperframes/commit/9a07c95bb926b07d9652e390684e47f61b6f7a47) to skip drawing hidden graded media until it is visible again.
Cutroom modified the vendored runtime's variable bindings so a scene swap's media check reads composition variables only for media bound to one, instead of querying the whole page for every element of the swapped scenes.
Cutroom modified the vendored runtime's Web Audio transport and audio FX so its mixer moves faders live, meters clips entering a bus, auditions media versions after their effects, and refreshes a static fader's gain. When the audio context is already running, the transport routes clips through the mixer before playback starts.
Cutroom modified the vendored runtime's scene loader so fetched scenes use the compiler's template selection and variable default order.
Cutroom modified the vendored compiler so the bundler and producer resolve mounted compositions from the project root, refuse circular mounts, and give hosts introduced by inlining their own runtime ids. Cutroom also modified the colour grading bake to export the preview's 3D texture.

Cutroom modified the vendored engine's media probe and video frame extractor, and the producer's distributed plan reader, to time video reads from a file's earliest audio or video timestamp, never below zero, and to count each seek from FFmpeg's own start for the file, so every FFmpeg version reads the same pictures from Matroska and MPEG-TS.

Cutroom modified the vendored standalone entry so a scene exported or bundled on its own keeps its own width and height.

Cutroom adapted the [upstream WebM color fix](https://github.com/heygen-com/hyperframes/pull/9362) in the vendored file and streaming encoders. WebM uses a BT.709 matrix and primaries, limited range, and the sRGB transfer of the captured frames. The conversion keeps transparency.

Cutroom adapted the [upstream media source detection fix](https://github.com/heygen-com/hyperframes/commit/f3257c08f37c9bd09f90f7f81d4a197dfbe0bacd) in the vendored parser and producer. Export checks timed audio and video in the browser when a script writes a source through a target it cannot trace.

Cutroom does not ship the `@hyperframes/studio` editor. Capture and rendering adapters build on the public Studio server and CLI implementations.

Cutroom does not include code or assets extracted from the proprietary HyperFrames desktop application. HyperFrames and HeyGen names describe dependency provenance, not affiliation or endorsement.

The authored Motion inspector uses the public `parseGsapScript`, `parseGsapScriptAcornForWrite` and `updateAnimationInScript` APIs from `@hyperframes/parsers` 0.10.72 on the server. Cutroom supplies its own inspector and literal-edit boundary; no Studio interface was copied. Only the requested literal from the writer's output is applied, preserving the surrounding source.

Freeze frame follows the two-second hold in public `@hyperframes/studio-server` 0.10.72. Cutroom extracts the picture on its preview frame grid and uses its timeline commands and project history to write the edit. The history engine gives Cutroom the recorded history before replay so it can protect referenced stills. It rolls back earlier file writes when replay fails partway through.

Cutroom includes modified copies of the [HyperFrames v0.9.26 history engine source](https://github.com/heygen-com/hyperframes/tree/v0.9.26/packages/studio-server/src/history) in `src/server/history/` under [Apache-2.0](licenses/HYPERFRAMES.txt), copyright 2026 HeyGen, Inc. The attributed tests and log fixture in `tests/history/` come from the same release. Cutroom adjusted imports, moved its replay validation and rollback patch into TypeScript, retained the history-writing portion of `videoState.ts`, and adapted the tests for Bun. Studio owns its routes, file mutation helpers, project signature, safe paths, write receipts, and active preview file streams. Cutroom modified the vendored Studio server's build and manifest to add a `history-host` entry that exposes these shared helpers. It shares Studio's chunks, so Cutroom's history engine and Studio's routes use the same registries. History budget accounting also incorporates the [upstream fix for outstanding write receipts](https://github.com/heygen-com/hyperframes/commit/3f0a20b2c3cb1de43f80287f7227606abff6f501).

The Library's categories in `src/server/library/registry.ts` follow `resolveBlockCategory` from HyperFrames `packages/core/src/registry/types.ts` (Apache-2.0), which the package does not export; Cutroom adds titles and lower thirds. Cutroom ships posters for some Library rows in `src/server/library/posters/`: still frames rendered by `scripts/draw-library-posters.ts` from the items of the [HyperFrames v0.10.72 registry](https://github.com/heygen-com/hyperframes/tree/v0.10.72/registry), copyright 2026 HeyGen, Inc., under [Apache-2.0](licenses/HYPERFRAMES.txt). Items that bundle pictures or video get no poster, since the registry's license may not cover those files. The rest of the Library, items' code and files, is still downloaded only when added: items are downloaded from the HyperFrames registry when an owner or agent adds one, and keep the license their registry entry states, or the registry repository's Apache-2.0 when they state none, recorded in the project's `cutroom.json`. Cutroom copies GSAP's own plugins from its pinned `gsap` package into a project when an added item uses them.

Cutroom modified the vendored producer to take the effective entry and scene sources from its render host, including saved track mixing and freeze frames prepared for export. Its browser probe skips hidden media and reconciles discovered tracks with authored picture and sample placement. The capture server uses Cutroom's project path checks and response headers, and the producer adds Cutroom's render-only styles and scripts to the verified runtime.

The producer carries picture slots through the local range plan. The local range plan reads the project files it leaves out from the project in place and has no size limit, since it never leaves the machine. The chunk renderer hashes its output file in pieces, so a layer over 2 GiB finishes. The render host supplies the exact frame rate, selects the project files and capture runs, publishes progress, and mixes and aligns the marked range's audio. MP4, MOV and WebM ranges use the producer's existing chunk encoders. Direct exports use its audio stage too. The audio stage brings the mix to a loudness the render host asks for, with one gain and the true-peak limiter. The producer also touches a reused GIF transcode so Cutroom's cache sweep keeps it. Its range chunks hold every video drawn from extracted frames unloaded, sized from the extractor's metadata, as the in-process renderer does. Frame capture applies that size even to a video with a poster attribute. Cutroom's own GIF encoder in `src/server/hyperframes/gif.ts` follows the producer's palette and frame-clearing stages, building the palette from every pixel.

Cutroom's local marked export plan keeps the screenshot capture mode requested for adjustment layers and records it in the same encoder settings the renderer uses.

`src/server/hyperframes/puppeteerLaunch.ts` applies two version-checked loading transforms to Apache-2.0 `@puppeteer/browsers` 3.2.4 in the render worker: browsers stay in the worker's process group so stopping an export also stops its browsers, and long Linux scratch paths are passed to Chromium through `/proc/self/cwd`. Dependency files remain unchanged.

Cutroom modified the vendored audio automation and speed ramp sources to extend rate lanes with a signed clock offset, so trims and splits keep the authored curve, and to give points named eases. They reuse HyperFrames' rate sampler and integration grid.

The vendored producer uses core's mounted scene path resolution and nested mount identity, just as the preview compiler does.

## GSAP

GSAP 3.15.0 retains its [Standard No Charge License](https://gsap.com/community/standard-license/), including restrictions on competing visual animation builders. Cutroom's scope is local video composition and export. The licensor's FAQ permits AI-generated GSAP code and niche visual tools that do not directly compete with Webflow. Reassess that license before adding website-building capabilities or changing the product's scope. GSAP is not covered by Cutroom's MIT license. New projects copy the installed `dist/gsap.min.js` distribution, including its embedded copyright and license notice, into `assets/vendor/` for offline preview and export.

## Native agents

Codex and Claude Code are installed and authenticated by the user. Cutroom does not modify their binaries, proxy their billing, or redistribute user credentials.

`@anthropic-ai/claude-agent-sdk` retains Anthropic's [applicable terms](https://code.claude.com/docs/en/legal-and-compliance). Its package notice is preserved in [licenses/ANTHROPIC-AGENT-SDK.txt](licenses/ANTHROPIC-AGENT-SDK.txt). The SDK drives the user's unmodified installed Claude Code executable.

## Interface assets

Inter, Instrument Sans and Martian Mono are vendored in `src/client/fonts/` as variable WOFF2 files and distributed under the SIL Open Font License 1.1. Inter is `web/InterVariable.woff2` from the [Inter 4.1 release](https://github.com/rsms/inter/releases/tag/v4.1), unchanged. The interface reads Inter and Martian Mono; Instrument Sans is there for new projects. Their notices are preserved in [licenses/INTER.txt](licenses/INTER.txt), [licenses/INSTRUMENT-SANS.txt](licenses/INSTRUMENT-SANS.txt) and [licenses/MARTIAN-MONO.txt](licenses/MARTIAN-MONO.txt). IBM Plex Sans is also distributed under the SIL Open Font License 1.1; its notice is preserved in [licenses/IBM-PLEX-SANS.txt](licenses/IBM-PLEX-SANS.txt). Oswald, Fraunces and a full-range Martian Mono are vendored in `src/server/projects/fonts/` as variable WOFF2 files, converted losslessly with `woff2_compress` from the variable TrueType files in [google/fonts](https://github.com/google/fonts) (`ofl/oswald` at commit 8b0a1d0, `ofl/fraunces` at 4024282, `ofl/martianmono` at c8bba5c). They are distributed under the SIL Open Font License 1.1, and none of the three has a Reserved Font Name. Their notices are preserved in [licenses/OSWALD.txt](licenses/OSWALD.txt), [licenses/FRAUNCES.txt](licenses/FRAUNCES.txt) and [licenses/MARTIAN-MONO.txt](licenses/MARTIAN-MONO.txt). New projects receive Instrument Sans, Oswald, Fraunces and Martian Mono, each beside its license as `assets/fonts/<Name>-LICENSE.txt`, so compositions remain self-contained and titles can use them.

The Cutroom logo, mark, favicons, and application icon are original Cutroom assets.

Phosphor icons retain the MIT license of `@phosphor-icons/react`. React, Hono, Zustand, Vite, CodeMirror and Lezer (the code panel's editor), and other dependencies retain the license files in their installed packages.

`src/client/reset.css` is Tailwind CSS v4.3.5's preflight stylesheet, MIT-licensed, with its theme lookups replaced by Cutroom's font tokens and a pointer cursor on enabled buttons. Its notice is preserved in [licenses/TAILWIND-PREFLIGHT.txt](licenses/TAILWIND-PREFLIGHT.txt).

Lightning CSS 1.33.0 parses and rewrites the inspector's inline opacity styles. Its MPL-2.0 license is retained in `node_modules/lightningcss/LICENSE`, including in the production package. The dependency source is unchanged.

## Packaged runtimes

Electron's distribution retains `LICENSE` and `LICENSES.chromium.html`. Packaged Node.js retains its runtime license, including bundled third-party notices. Bun's license and runtime dependency information are preserved in [licenses/BUN.txt](licenses/BUN.txt); corresponding source is available at [oven-sh/bun, tag bun-v1.4.4](https://github.com/oven-sh/bun/tree/bun-v1.4.4).

FFmpeg and a Chromium-compatible browser are external prerequisites. Local transcription uses an independently installed Whisper runtime and model. Those tools and media files retain their own licenses.

Signalsmith Stretch is MIT-licensed. The render worker uses the Emscripten build from [Signalsmith Audio, commit 88061fd4](https://github.com/Signalsmith-Audio/signalsmith-stretch/tree/88061fd4eda56a2353c5d65c74aa3f4ccf76f9da/web/emscripten) to stretch local audio under authored speed ramps. The original SHA-256 is `f4af9d616062c67dbfe6a98d9bfd39f0149246f02c111122a10936f5c63d5cf6`. Cutroom adds an optional seed source to the generated JavaScript so each render of the same clip uses the same phase. The WASM payload is unchanged. The package preserves notices for [Signalsmith Stretch](licenses/SIGNALSMITH-STRETCH.txt), [Signalsmith Linear 0.6.6](licenses/SIGNALSMITH-LINEAR.txt), [Emscripten](licenses/EMSCRIPTEN.txt), and [musl](licenses/MUSL.txt).
