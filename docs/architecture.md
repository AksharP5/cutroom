# Architecture

Cutroom runs a local Bun/Hono server and a React editor. Start at [`src/server/app.ts`](../src/server/app.ts) for server routes.

## Cutroom's own editor

The editor starts at [`src/client/App.tsx`](../src/client/App.tsx). The Electron app hosts the same editor; see [`src/desktop/main.ts`](../src/desktop/main.ts).

## The shared server

The window and outside agents use one server for each user and port. Whoever needs it first starts it as its own process, and nobody owns it; see [`src/local/server.ts`](../src/local/server.ts). The server takes the port and locks the data folder before it opens a project, so a second one exits without touching any files. Its output goes to `logs/server.log` in the application data folder.

The window and each `cutroom mcp` keep a request open on a Unix socket in the data folder that only your account can use. The server [stops itself](../src/server/lifetime.ts) after ten minutes with no window, page or agent connected and nothing running. Exports, agent runs, transcriptions, media imports, background removal and project copies count as running. Editing proxies and filmstrips do not, because Cutroom can build them again.

Chats run in the environment of the window that connected last, so they use the account you chose for them even when an outside agent started the server. All Codex chats share one process. If a Codex turn is running when a window opens with a different environment, Codex chats keep the earlier window's environment until no Codex turn is running.

Each page follows its project and chat over [WebSockets](../src/server/eventSockets.ts), because a browser gives one address only six ordinary connections across all its tabs. The same addresses answer a plain request with server-sent events. An open page keeps the server up either way. The editor already receives the chat history over that stream. It sends `Prefer: return=minimal` on turns, follow-ups, answers and interruptions to get just the chat ID and, for a linked T3 Code thread, whether the message was queued. Other callers get the full session by default.

A request to stop goes over the same socket. The public port has no way to stop the server, so pages, previews and MCP tools cannot. The server refuses while anything is running and says what it is. When you open a version that differs from the server's, the window replaces the server, or waits for its work to finish first. An agent replaces only an older server. When a newer version is serving, such as an installed copy beside a source checkout, the agent uses that version's tools instead.

An update downloads beside the installed version. When you restart or close the window with nothing running, the old server stops, `app/current` moves to the new version, and the next start uses it. If the new version's window does not open, the launcher goes back to the previous one.

[`cutroom mcp`](../src/server/mcp/stdio.ts) keeps the agent's connection and passes messages to a [bridge](../src/server/mcp/bridge.ts) of the version that is running, which it replaces after an update. [`cutroom call` and `cutroom tools`](../src/server/shell.ts) use the same tool definitions, so a new MCP tool is also a new command.

A source checkout shares its server too, but the server stops as soon as nothing uses it, so the next start runs your current code. On Windows the window still starts and stops its own server.

## Projects and edits

Projects are HyperFrames folders. The registry points to them; it does not hold their media or compositions. `index.html` is the main timeline. Other root-level HTML compositions are timelines too, while nested compositions can be placed as clips. `cutroom.json` holds annotations and transcripts; `.cutroom/` holds Cutroom-specific files such as review state and renders.

The [project store](../src/server/projects/store.ts) serializes writes and owns the project's [history](../src/server/history). The [timeline schema](../src/shared/timeline/schema.ts) defines commands, and [`apply.ts`](../src/shared/timeline/apply.ts) applies them. The editor uses that engine to show a pending edit; the server validates and writes the result to the composition. UI and MCP edits share the same operations and history. Undo is scoped to the actor's edits so one person's undo does not rewind unrelated work. File watchers notify the editor about writes made outside Cutroom.

## Footage pipeline

HyperFrames plays compositions inside a sandboxed iframe. The server's [preview bridge](../src/server/hyperframes/previewBridge.ts) connects it to the editor's controls. The [GPU footage pipeline](../src/client/pipeline) draws eligible video on the same playback clock; HyperFrames draws graphics and handles footage the pipeline cannot play. The two reach the screen separately, so when a full-frame video HyperFrames plays is about to end during Play, the pipeline draws the next picture beneath it two frames early.

The viewer waits for a plan with footage it can draw before it opens a WebGL context or compiles shaders. It draws footage below the page and uses a second canvas for cutouts above titles and graphics. If either canvas needed for the current frame loses its WebGL context, HyperFrames takes over the whole picture. When the context returns, the viewer redraws at the current playhead.

For video drawn by the page, the bridge holds the paused frame on a canvas. A transparent mask keeps the video layer ready behind that still, so Play can uncover it without flashing the page background. Before seeking, the bridge hides the video again so HyperFrames does not make a second copy of the same frame. During Play, HyperFrames does the same for the next video in the last half second before its cut, so a busy computer has its picture ready to show.

For a generated camera and screen edit, the viewer can keep the same soundtrack and captions while the GPU draws both angles, including the angle the page originally hid. Each project keeps these checks on its newest preview, so opening another project leaves the first one ready for edits. The server compares the compiled preview with the loaded page, allowing verified changes to video placement, existing track faders or [one linked audio clip's gain](editing.md#timeline). The viewer checks both footage plans, waits for the loaded page to apply the gains and uses the drawn boxes for selection. Changes to audio routing, effects or automation require a fresh page. If the GPU stops after a switch, the viewer loads the saved composition before letting the page show video again. This does not change export eligibility.

After a track fader saves generated IDs on the clips it routes, a Script cut or restore can still update the paused preview without recompiling the page. The server checks that the IDs are unique, that surviving clips keep their IDs and that nothing else on the page refers to them. A restored clip takes its own ID and must match the original track routing. If you move a fader during Play after that edit, the server compares the saved page, its dependencies and the mix settings with what it sent the viewer. Only the fader levels may differ. Pages with prepared speed ramps still compile so a video's separate soundtrack moves with it.

With GPU playback off, Play waits for a pending cut so the old soundtrack cannot start while the edit saves. During playback, faders, mute and solo go straight to the mixer and keep the playhead moving while the edit saves. The playing page can take saved track switches from `cutroom.json` in place. After a save, the previous page can play while the picture reloads if its sound clips and mix still match. A silent page can also play forward from the end of a new recording. During playback, the playing page takes cuts, trims, slips, levels and other edits further ahead in place. Everything else waits for a fresh page: an edit to what plays within the next half second, a zoom or look, a title's length or motion, or the speed of a clip with sound. A scene key only moves the camera and screen, so the open page shows it in place, playing or stopped, even in an edit with speed ramps. The page keeps the sound prepared for each ramp, so edits elsewhere update in place, playing or stopped. A new ramp, or a cut inside one with sound, needs a fresh page.

For other edits during playback, a fresh page loads in the background while the old one plays on. Once the GPU pipeline draws the saved edit, the playing page takes its new sound timing and levels too. An edit that changes only levels, mute or solo needs no fresh page. Sounds the edit adds load first, so playback never stops to wait for them. When an edit changes what you hear now, the timeline tells the page as soon as it shows the edit, before the save. The page stops the old sound and starts the new one from the files it already has, including recorded voiceovers. Starting playback with Space, L, Play Around or a loop restart sends the edited timing with the start. Until the saved mix takes over, the editor refreshes the next eight seconds of sound as the playhead advances. Undo works the same way. The mixer can cue a restored clip up to 150 ms early and keep it silent until the cut, even if the page is busy. When several cuts of a WAV play as one stream, the preview checks the source time of the clip under the playhead before it lets that stream keep playing. If a later cut changes, the mixer plays the restored clip separately and books both sides of the cut on the same audio clock. Starting playback within 150 ms of that splice gives the first seek up to 50 ms to finish. If the save fails, the old sound comes back. Effects, speed ramps and sound inside scenes wait for the fresh page. When it is ready it starts unheard, falls into step with the old page, and the two swap sound in one short fade. The fresh page asks the browser for its own process with a `Document-Isolation-Policy` header, so its startup does not hold up the page that plays. Browsers without that header load it as before.

At a cut, the next sound starts a little before its clip, unheard, and a short delay puts it in step with the playhead. After a split it starts just before the split, playing what the piece before it still plays, so no gap is heard. Both sides of the cut then change over on the audio clock, so the cut stays on time while the page is busy. For a trimmed recording at constant speed, the last fade also uses the position in the source file. It must finish by the first excluded sample, even if the playhead is a fraction of a millisecond behind.

### Scrub proxies

The preview can draw scrub proxy frames while the playhead moves, then seek the source for the exact picture when it stops. A small `timeline_view` reads its frames from the same proxies ([when](mcp.md)).

### Colour grading

Cutroom edits the colour controls in HyperFrames' `data-color-grading` attribute and keeps the other settings on the original clip. Explicit values override preset defaults, including a reset to zero. Direct export bakes colour corrections into a LUT. The viewer draws the vignette after the colour mix. When the vignette comes last, over the whole frame, direct MP4 export draws the footage, titles and dissolves first and then darkens them with a mask of the same shape. A vignette on a clip that is cropped, moved or dissolving darkens that clip's picture first. A vignette on a zoomed or blended clip, a still or footage of another shape than the frame, and effects such as grain and scanlines, use HyperFrames capture.

### Editing proxies

When the browser cannot decode the source video for playback, Cutroom can build an H.264 editing proxy. When several recordings need a proxy, the viewers waiting for video take priority over background work. On systems with at least four logical CPUs, up to four viewers can encode at once at a lower priority than the editor. The proxy preserves source frame times and leaves the original file alone. Exports and saved frames use the source.

Opaque SDR footage above 1080p that the browser can decode gets a 1080p editing proxy too, once a timeline using it is open in the viewer. HyperFrames plays the source until the proxy is ready. The proxy is made after filmstrips, waveforms and scrub proxies, at the lowest priority, and on Linux and macOS it pauses while the viewer plays or scrubs. It takes about 90 to 150 MB for each minute of footage. Cutroom does not make one that would leave the disk with less than 5 GB free. When the playhead stops on a clip shown larger than its proxy, the viewer draws that frame again from the source.

The footage pipeline reads MP4 and QuickTime files. For an opaque SDR H.264 recording in Matroska (MKV), Cutroom copies the video stream into an MP4 in the project's cache without re-encoding it. The copy keeps the original frame times. HyperFrames draws the clip while the copy is being made.

## Export dialog

The [Export dialog](editing.md#export) starts a job in a [Node worker](../src/server/hyperframes/renderWorker.ts). FFmpeg can encode eligible footage directly for MP4 export. When the composition needs the browser, HyperFrames captures frames in Chromium. The export mixes audio from the sources and does not replace them.

## Agents and MCP

[Native agent adapters](../src/server/agents) run the installed providers with their own configuration and sessions. Both native agents and external clients use the [MCP tools](mcp.md) for project edits. The server exposes those tools over local HTTP at `/mcp`; the [bridge](../src/server/mcp/bridge.ts) forwards requests to it.

## Contributing

See the [design system](design.md) for editor UI conventions and the [HyperFrames source guide](hyperframes.md) for engine and runtime changes. Cutroom-specific render hooks cross `RenderHost`; vendored code does not import Cutroom. The [README](../README.md#develop) lists the local checks.
