# Architecture

Cutroom runs a local Bun/Hono server and a React editor. Start at [`src/server/app.ts`](../src/server/app.ts) for server routes.

## Cutroom's own editor

The editor starts at [`src/client/App.tsx`](../src/client/App.tsx). The Electron app hosts the same editor and starts the server when it needs one; see [`src/desktop/main.ts`](../src/desktop/main.ts).

## Projects and edits

Projects are HyperFrames folders. The registry points to them; it does not hold their media or compositions. `index.html` is the main timeline. Other root-level HTML compositions are timelines too, while nested compositions can be placed as clips. `cutroom.json` holds annotations and transcripts; `.cutroom/` holds Cutroom-specific files such as review state and renders.

The [project store](../src/server/projects/store.ts) serializes writes and owns the project's [history](../src/server/history). The [timeline schema](../src/shared/timeline/schema.ts) defines commands, and [`apply.ts`](../src/shared/timeline/apply.ts) applies them. The editor uses that engine to show a pending edit; the server validates and writes the result to the composition. UI and MCP edits share the same operations and history. Undo is scoped to the actor's edits so one person's undo does not rewind unrelated work. File watchers notify the editor about writes made outside Cutroom.

## Footage pipeline

HyperFrames plays compositions inside a sandboxed iframe. The server's [preview bridge](../src/server/hyperframes/previewBridge.ts) connects it to the editor's controls. The [GPU footage pipeline](../src/client/pipeline) draws eligible video on the same playback clock; HyperFrames draws graphics and handles footage the pipeline cannot play.

For a generated camera and screen edit, the viewer can keep the same soundtrack and captions while the GPU draws both angles, including the angle the page originally hid. The server compares the compiled preview with the loaded page, allowing verified changes to video placement, existing track faders or [one linked audio clip's gain](editing.md#timeline). The viewer checks both footage plans, waits for the loaded page to apply the gains and uses the drawn boxes for selection. Changes to audio routing, effects or automation require a fresh page. If the GPU stops after a switch, the viewer loads the saved composition before letting the page show video again. This does not change export eligibility.

When you edit during playback, a fresh page loads in the background while the old one plays on. Once the GPU pipeline draws the saved edit, the playing page takes its new sound timing too, as long as nothing you hear in the next half second changes. Sounds the edit adds load first, so playback never stops to wait for them; if it gets close to the cut before they are ready, the page keeps its old sound until the fresh page takes over. Undo returns to the earlier sound at once. Track gains, effects, speed ramps and sound inside scenes wait for the fresh page. The fresh page asks the browser for its own process with a `Document-Isolation-Policy` header, so its startup does not hold up the page that plays. Browsers without that header load it as before.

### Scrub proxies

The preview can draw scrub proxy frames while the playhead moves, then seek the source for the exact picture when it stops.

### Colour grading

Cutroom edits the colour controls in HyperFrames' `data-color-grading` attribute and keeps the other settings on the original clip. Explicit basic values override preset defaults, including a reset to zero. Direct export bakes colour corrections into a LUT. Spatial effects such as scanlines, grain and vignettes need more than a colour lookup, so the viewer and export use the HyperFrames shader for those clips.

### Editing proxies

When the browser cannot decode the source video for playback, Cutroom can build an H.264 editing proxy. The proxy preserves source frame times and leaves the original file alone. Exports and MCP frame captures use the source.

The footage pipeline reads MP4 and QuickTime files. For an opaque SDR H.264 recording in Matroska (MKV), Cutroom copies the video stream into an MP4 in the project's cache without re-encoding it. The copy keeps the original frame times. HyperFrames draws the clip while the copy is being made.

## Export dialog

The [Export dialog](editing.md#export) starts a job in a [Node worker](../src/server/hyperframes/renderWorker.ts). FFmpeg can encode eligible footage directly for MP4 export. When the composition needs the browser, HyperFrames captures frames in Chromium. The export mixes audio from the sources and does not replace them.

## Agents and MCP

[Native agent adapters](../src/server/agents) run the installed providers with their own configuration and sessions. Both native agents and external clients use the [MCP tools](mcp.md) for project edits. The server exposes those tools over local HTTP at `/mcp`; the [stdio bridge](../src/server/mcp/stdio.ts) forwards requests to it.

## Contributing

See the [design system](design.md) for editor UI conventions and the [HyperFrames source guide](hyperframes.md) for engine and runtime changes. Cutroom-specific render hooks cross `RenderHost`; vendored code does not import Cutroom. The [README](../README.md#develop) lists the local checks.
