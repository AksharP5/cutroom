# Cutroom

A local video editor for HyperFrames projects. Edit the timeline yourself, or work with Codex and Claude Code through the same project files and undo history.

![Cutroom with the script open beside a talking head, B-roll, a title, captions and a music bed](docs/editor.png)

- Cut and mix footage, [grade a clip or its source](docs/editing.md#colour) without losing HyperFrames effects, add a vignette to one shot or the whole video, match a camera's colours to a reference still, animate clip properties, and edit HyperFrames compositions. Select a video or audio clip and press Ctrl+D for Duration or R for Speed in the inspector.
- Switch between a synced camera, screen and combined views with the [scene keys](docs/keyboard.md#editing) while the timeline plays. Click a scene above the video tracks to select its clips, or either angle in the viewer to inspect it. [Export](docs/editing.md#export) one view throughout without changing the cut.
- Draw on the viewer or pin a timed comment, then send your notes to an agent.
- Transcribe footage locally and read the [script](docs/editing.md#script) by clip or in paragraphs. Read just the edit or show cut words and restore them to the timeline. Find a phrase, every "um" or words said twice in a row, and cut them all at once. Add [captions](docs/editing.md#captions) that fit the frame and correct a caption in place.
- [Find the beats](docs/editing.md#beats) in a song and snap cuts to them.
- Even out dialogue levels across selected clips. Use Shift+T to [crossfade sound](docs/editing.md#transitions) and adjust the length without adding a picture dissolve. Export at -16 or -14 LUFS without changing the timeline mix.
- Save the finished mix as a 48 kHz, 24-bit stereo WAV, with optional dialogue, music and effects stems.
- Save chapters and SRT captions beside the video.
- Export MP4, MOV, WebM or GIF locally, or finish the edit in DaVinci Resolve. [Check the saved video](docs/editing.md#export) for missing frames, start times and possible single-frame flashes.
- Put titles behind a subject with Remove background. MP4 export composites the cutout directly and reuses unchanged titles, captions and scenes.

## Install

Download the [Linux release](https://github.com/AksharP5/cutroom/releases), extract it, and run `./install.sh` to add Cutroom to your app launcher. Use `./cutroom` to run the portable copy directly. On Ubuntu 23.10 or later, install it and run the command `./install.sh` prints, which allows Cutroom's sandbox. Installed copies check for new Linux releases in the background, verify the SHA-256 checksum, and switch when you restart or close the window. In **Settings → Updates**, you can turn off automatic updates or choose **Check now**. Settings shows the download progress while you wait. When the update is ready, the same button becomes **Restart to update**. Restarting this way reopens your project at the saved playhead. An update waits until nothing is running. The package includes Bun and Node.js. Install FFmpeg 5.1 or newer and Google Chrome or Chromium for local exports; Chromium from the Snap Store does not work.

### From source

Requires Bun 1.4.4 or newer, Node.js 22.19 or newer, Git, FFmpeg 5.1 or newer with ffprobe, and Google Chrome or Chromium. The first install builds the bundled HyperFrames packages.

```sh
bun install --frozen-lockfile
bun run build
bun run desktop
```

For the browser interface, run `bun start` and open `http://127.0.0.1:4317`. For development, use `bun run dev`.

## Open a project

Create a project or open a HyperFrames folder containing `index.html`. New projects live in `~/Videos/Cutroom`, and application data lives in `~/.local/share/cutroom`. Set `CUTROOM_PROJECTS_DIR` or `CUTROOM_DATA_DIR` to change those paths.

If playback stutters, check `logs/playback.jsonl` in the application data folder. About every five seconds during playback and when you stop, Cutroom records the project ID, frame counts and the longest gap between frames. It also records the playhead, the last frame the footage viewer drew, the preview clock, buffering, seek and audio state, and why a stalled draw fell back to the preview. Suspended windows start a new measurement when they resume. The log stays on your computer. Cutroom rotates it at 2 MiB and keeps one backup, `playback.1.jsonl`.

When Chromium renders WebGL in software, Cutroom can play a plain, full-frame shot directly. Pausing, grading the shot or adding effects brings back the full compositor. This only affects the viewer.

You can play and seek through new footage while the timeline filmstrips are still filling in. On Linux and macOS, those background jobs pause while the GPU viewer is playing or seeking.

Right-click a file in Media and choose **Place on top** to add B-roll without cutting the shot underneath. If a song runs past the picture, **Trim to picture** ends it there without changing the source file.

Home updates when another window adds, renames or removes a project. Projects your agents create appear there too. If an agent renames the project you're editing, its name changes in the editor.

When projects share a name, Home, the editor and the window title show the part of the folder path that tells them apart. For a folder Cutroom created, this can be the eight characters at the end of its name. Hover over the project on Home or its name in the editor to see the full path.

Right-click a project on Home to rename, duplicate, or remove it from the list. Duplicate copies the project into a sibling folder with a fresh undo history. When space allows, the copy keeps its own finished proxies, waveforms, filmstrips and thumbnails. **Remove from list** hides the project and leaves its files in place. Open the folder again to bring it back.

If you move or rename a project's folder, Cutroom asks where it went, at once if the project is open and otherwise when you click it on Home. Choose the new place. It keeps its chats and undo history. **Open folder** also recognizes a folder moved on the same disk.

Install and authenticate Codex or Claude Code to use the Agent panel. Type `$` in the composer to choose a native skill. Cutroom uses the provider's own configuration and shows its approvals in chat. [Agent setup and review workflow](docs/agents.md).

[Editing and export](docs/editing.md) · [Keyboard shortcuts](docs/keyboard.md) · [Local transcription](docs/transcription.md)

## MCP

Agents outside Cutroom can edit, transcribe, import and export whether or not the window is open. With Cutroom installed, add it to yours once:

```sh
codex mcp add cutroom -- cutroom mcp
claude mcp add --scope user cutroom -- cutroom mcp
```

If your shell can't find `cutroom`, use `~/.local/bin/cutroom`. **Settings → Agents → Copy command** gives the exact command, including for a portable copy or a source checkout.

The window and your agents share one background server. It starts when either needs it, keeps working when you close the window, and stops ten minutes after the last one leaves. Run `cutroom server` to keep it up yourself. Set `CUTROOM_PORT` to change the port. See the [MCP guide](docs/mcp.md) for tool inputs and examples.

### From a shell

An agent without MCP, or a script, can run the same tools as commands. Nothing needs setting up.

```sh
cutroom help
cutroom tools timeline_edit
cutroom tools timeline_edit move
cutroom call projects_list '{}'
```

See [Run tools from a shell](docs/mcp.md#run-tools-from-a-shell).

## Develop

```sh
bun run check
bun test
bun run test:e2e
bun run format:check
```

Name a test file `*.timed.test.ts` when a test in it passes or fails on elapsed time. CI runs those files alone, after the rest run in parallel. Set `CUTROOM_BROWSER_PATH` if the tests need a specific Chromium executable. Run `bun run package` to build the Linux archive.

[Architecture](docs/architecture.md) · [Updating HyperFrames](docs/hyperframes.md)

## License

Cutroom's original code is [MIT-licensed](LICENSE). Dependencies retain their own licenses. [Third-party notices](THIRD_PARTY_NOTICES.md).
