# MCP tools

Give your agent the command `cutroom mcp`. It works with the window open or closed, and every tool is available. In **Settings → Agents**, **Copy command** gives the same command for your copy of Cutroom.

The first tool call starts Cutroom's background server if it isn't running. When Cutroom updates, the connection stays open and the agent gets the new version's tools.

Cancelling a call stops queued edits and retries for that call, including during a restart. A write that Cutroom already accepted may still finish. Check the project and its history before repeating an interrupted edit.

You can also connect over HTTP with the **MCP address** in Settings. Cutroom must already be running, and `media_import` is not available. Run `cutroom server` to keep it running without a window. The endpoint at `/mcp` accepts only loopback origins.

## Run tools from a shell

An installed copy of Cutroom also runs every tool as a command, with no MCP setup and no window. `cutroom help` or `cutroom --help` lists the commands. `cutroom --version` prints the installed version. You can pass `--help` or `--version` after a command without running it.

```sh
cutroom tools                      # every tool, one line each
cutroom tools timeline_edit        # what it does, the input it takes and its commands
cutroom tools timeline_edit move   # the input one command takes
cutroom call projects_list '{}'
cutroom call timeline_edit - < edit.json
cutroom status                     # whether the server runs and what it is working on
cutroom stop
```

`cutroom call` starts the server if it isn't running and prints one line of JSON, `{"result": ...}`. An edit's line also has the `historyId` that `history_undo` takes. Tools that return pictures save them in Cutroom's data folder and print their paths, and Cutroom deletes them after a day. Errors go to stderr. The exit code is 1 when a tool fails and 2 when the command or its JSON is wrong.

Exports and transcriptions carry on after the command returns. Read `export_status` or `transcription_status` until they finish.

By default, `cutroom call` records edits as Shell. Give each parallel agent a different `CUTROOM_AGENT_NAME` and keep it consistent across calls. Shell commands with the same name share review claims and Undo history.

`cutroom stop` refuses while the window is open or anything is running, and says which.

## Tools

| Tool                                                            | Behavior                                                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `projects_list`                                                 | List registered project folders.                                               |
| `project_create`, `project_import`                              | Create a composition or register an existing folder.                           |
| `project_rename`                                                | Change a project's display name. Its folder, history and ID stay.              |
| `project_duplicate`, `project_duplicate_status`                 | Copy a project beside its folder as a background job, with fresh history.      |
| `project_read`                                                  | Read annotations, transcript metadata and the timelines.                       |
| `project_lint`                                                  | Lint every timeline: counts and findings, errors first.                        |
| `media_list`                                                    | List source files used by video and audio clips.                               |
| `media_files`                                                   | Find stills, video, and audio in the project, with length, size and rate.      |
| `media_view`                                                    | Look at up to eight pictures from a video in Media.                            |
| `media_import`                                                  | Import files by absolute path. Not available over HTTP.                        |
| `media_rename`, `media_remove`                                  | Rename a media or source file with its references, or move it to the trash.    |
| `media_relink`                                                  | Put a file from Media in place of a missing one.                               |
| `source_marks`                                                  | Read a media file's saved In and Out marks.                                    |
| `source_read`, `source_write`                                   | Read source and save with its exact expected version.                          |
| `motion_read`, `motion_update`, `motion_add_fade`               | Inspect inline GSAP motion, edit one authored literal, or add a fade-in.       |
| `layer_text_list`, `layer_text_update`                          | Edit the words and look of one part inside a timed graphic.                    |
| `annotation_add`, `annotation_update`, `annotation_remove`      | Add a new timed note, edit its content, or remove an unsent note.              |
| `review_list`, `review_add`                                     | Read the review queue or add a queued request.                                 |
| `review_claim`, `review_complete`, `review_block`               | Start, finish, or ask a question about a queued note.                          |
| `review_reorder`                                                | Move a note before another or to the end (outside clients only).               |
| `review_withdraw`                                               | Withdraw a note cancelled by a newer message.                                  |
| `review_accept`, `review_send_back`, `review_reply`             | Accept, send back, or answer notes (outside clients only).                     |
| `review_accept_all`                                             | Clear all agent edit marks in a composition or project (outside clients only). |
| `review_restore`, `review_release`                              | Re-queue a withdrawn note or a stuck claim.                                    |
| `transcripts_list`, `transcript_import`, `transcript_edit`      | Read word timing, import a script, cut or restore words, tighten pauses.       |
| `transcription_start`, `transcription_status`                   | Run and inspect local transcription.                                           |
| `subtitles_import`                                              | Attach an SRT or WebVTT file to a media file as its transcript.                |
| `captions_list`, `captions_edit`, `captions_export`             | Read, add, regenerate, restyle and correct captions, and export SRT or VTT.    |
| `variables_list`, `variables_preview`                           | Read a composition's variables, and set the overrides the viewer previews.     |
| `variables_set_default`, `variables_declare`, `variables_bind`  | Write a variable's default, declare one, or bind one to a clip.                |
| `variables_remove`                                              | Remove a variable, leaving its default where it was used.                      |
| `variables_instance_read`, `variables_instance_set`             | Read or save variable overrides on one mounted scene clip.                     |
| `fonts_list`, `fonts_add`                                       | List the project's and Google's fonts; download a Google font into it.         |
| `library_search`, `library_add`                                 | Find HyperFrames library items; add one as a scene clip with its files.        |
| `web_media_list`, `web_media_download`, `web_media_cancel`      | List files the project loads from the web, and download them into it.          |
| `luts_list`, `lut_import`, `grade_save_lut`, `grade_match`      | List, import or bake LUTs, or match a source to a reference still.             |
| `matte_status`, `matte_cancel`, `matte_download`                | Follow or stop background removal, or download its model.                      |
| `history_list`, `history_undo`, `history_redo`                  | Read project history and undo or redo this MCP session's edits.                |
| `timeline_read`, `timeline_edit`                                | Read the timeline in frames and apply a batch of commands.                     |
| `timeline_commands`                                             | Read the fields and notes of `timeline_edit` commands before using them.       |
| `timeline_duplicate`                                            | Copy a timeline beside it, as one undo step.                                   |
| `timeline_rename`                                               | Rename a timeline other than `index.html`, as one undo step.                   |
| `timeline_create`                                               | Add an empty timeline at the main timeline's format, as one undo step.         |
| `timeline_format_preview`                                       | Check a proposed project format and report clip edge movement.                 |
| `timeline_sync`                                                 | Line up camera and screen recordings of one take by their sound.               |
| `timeline_add_transitions`                                      | Add transitions and fades between selected clips.                              |
| `timeline_destinations`                                         | Read or set the destination tracks for Insert and Overwrite.                   |
| `timeline_copy`                                                 | Copy clips and linked partners into the in-app clipboard.                      |
| `timeline_view`                                                 | Render up to eight frames, or report composition setup errors.                 |
| `timeline_check`                                                | Find cut-off or overlapping text and stretches with no picture.                |
| `timeline_joins`                                                | Measure how each cut sounds: level at the edge, words cut, pauses kept.        |
| `clip_versions_set`, `clip_versions_list`                       | Give one clip several versions to choose between, and list them.               |
| `clip_version_show`, `clip_version_keep`                        | Show another version, or keep one and drop the rest.                           |
| `export_start`, `export_status`, `export_cancel`, `export_list` | Start, follow, and cancel the editor's render jobs, and list past renders.     |
| `export_frame`                                                  | Save one frame as a full-size PNG.                                             |
| `audio_duck`, `audio_carve`, `audio_loudness`                   | Duck or carve a bed under the voice; normalize clips; measure the mix.         |
| `beats_read`, `beats_edit`                                      | Read a song's beats as timeline frames; find, add or remove them.              |

Start with `projects_list` and keep the returned project ID. Before saving an existing file, `source_read` it and pass its exact version to `source_write`; a stale version is refused. To create a file and its parent folders, pass `expectedVersion: null`; an existing path is refused with 409.

A call with a field its tool doesn't have is refused before anything runs, and the error names the field and the closest real one: `Unknown field at commands[0].fadein. Did you mean fadeIn?` One such field refuses the whole `timeline_edit`, so nothing in the batch is saved. The reply then gives every field of each command that had a mistake, or lists the commands when one doesn't exist.

If the file has Cutroom's `data-cutroom-track-stacking` stylesheet, `source_write` updates it for the picture tracks in the saved HTML. Authored `z-index` rules still win. A source edit also updates existing generated rules for title fonts, keyframes and regions. Use the returned `content` and `version` for your next edit.

For edits outside Cutroom, `project_lint` reports `stale_track_stacking` with the affected `data-track-index` values. Opening that timeline with `timeline_read` repairs the rules outside Undo. Read the source again before writing to get the updated version.

Wait for saves to finish before moving a project folder. If `source_write` reports that the folder changed, reopen the original project and check its source and history before retrying. The write may already have landed. On Linux the save stays bound to the open folder. On macOS and Windows Cutroom checks for replacement but cannot prevent a move between a check and a file operation.

`source_write` only creates or edits `.html`, `.htm`, `.css`, `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`, `.svg` and `.json` files. Hidden paths, agent instruction files and tooling configuration such as `package.json`, `tsconfig.json` or `vite.config.js` are refused with 403, including through symlinks, whatever the approval. History cannot undo or restore them either.

`media_list` returns one row per local audio or video file a clip uses, ordered by `mediaPath`, with its use count: 25 by default, up to 100 with `limit`. Pass `nextOffset` as `offset` for the next page, and `composition` to list only the files one timeline uses. A video the browser cannot decode, such as HEVC, ProRes or DNxHR, has a `proxy` field with the state of its editing proxy: `queued`, `running` with `progress` from 0 to 1, `done`, or `failed` with `error`. Asking starts it. A video Cutroom is still checking can show `proxy` too, until it knows the browser can play the file. Exports always read the original file ([details](architecture.md#editing-proxies)). Every video also has a `filmstrip` field in the same shape for its timeline thumbnails.

`media_files` finds the project's files by name or relative path, 100 to a page, including files no timeline uses. Use the returned `path` for file tools such as `source_marks`. For a `timeline_edit` insert, pass the destination `composition` and use the returned `kind` and `src`; naming a video as `image`, or an image as `video`, is refused with `unsupported`. Each file has `bytes`. Video and audio add `duration` in seconds and `audio` (whether Cutroom can read the sound). For a delayed audio recording, `duration` includes the opening silence. Video adds `width`, `height` and `fps` as it plays, so a vertical phone recording is taller than it is wide. If the picture starts late or ends at a different time from the file, `videoRange` gives its `in` and exclusive `out` in source seconds.

For recordings with multiple audio tracks or unreadable sound, `audioTracks.count` counts tracks. A single stereo track has two channels. `audioTracks.selected` is the first readable track, numbered from 1. If it is `null`, a video insert adds only the picture and returns a notice. Inserting just the unreadable sound returns `unsupported`.

`media_view` takes a video's `path` from `media_files` and `time` for one picture or `times` for up to eight, in source seconds. It returns a 90-pixel-high JPEG per time, each followed by its time. It works before the video is placed and changes nothing.

`media_import` takes `projectId` and `paths`, absolute paths to video, audio or image files, and returns the imported paths under `assets/`. A taken name such as `recording.mp4` becomes `recording 2.mp4`. `#`, `%` and `?` are left out of names, so `50% off #1.mp4` becomes `50 off 1.mp4` and each returned path works as a clip's `src` in `index.html`. Use the returned names because Cutroom also drops any leading dots exposed by this change and shortens long names to fit the extension and copy number. Cutroom can hard-link an external file on its first import to the same filesystem. If the file already has other links or lives in a registered project, Cutroom gives the new import an independent copy. It uses a copy-on-write clone when supported. Files from other drives are copied. There is no file size limit. An iPhone photo such as `IMG_0412.heic` becomes `IMG_0412.jpg`, AIFF, CAF and WMA sound such as `whoosh.aiff` becomes `whoosh.flac`, and `voice.opus` is named `voice.ogg`. Undoing an edit leaves imported files in Media. Call it through the stdio bridge, which opens each file with your own permissions; the HTTP endpoint directs `media_import` calls there. Symlinks, directories and special files are refused. A file that is damaged, or that has no picture or sound to read, is left out and listed under `invalid` with the reason.

`media_rename` takes the path of a media file, a scene in a folder, or a CSS, script or JSON file, and a new name with the same extension. For video and audio, avoid names FFmpeg reads as patterns, such as `take %03d.mp4` or `50% [mix].wav`. `project_lint` flags these with `media_path_pattern` on an existing timeline. Rename a timeline with `timeline_rename`. Every reference in the project follows, as one undo step. `media_remove` moves a file to the project's `trash` folder, and `history_undo` moves it back. `index.html` and `cutroom.json` are refused. A file used by clips, pages, CSS or scripts is refused with 409 and its use count; `confirmUsed: true` removes it anyway and leaves those clips playing nothing. `media_relink` takes the `missing` path the clips name and the `path` of a file in Media, and moves that file to where the clips look for it; clips already playing it follow. [Details](editing.md#media-files).

`history_list` returns the newest 20 entries, up to 100 with `limit`, oldest first within the page. Pass `nextBefore` as `before` for older pages. Entries give the author (the person at the editor is `The owner`), `mine` for the calling session, `step` for edits that can be reversed, and the number of files touched. `history_undo` and `history_redo` act on the calling session's own edits; each connection has its own undo history, starting empty. Pass an `entryId` to undo a particular edit or redo a particular undo. Edits return their ID as `historyId` in the structured result; `timeline_edit` also gives it as a `historyId: <id>` text line after the JSON, for clients that read only text. An edit that changes nothing has no ID, and `timeline_edit` then ends with `Changed nothing` in place of a summary of the commands. When later work conflicts with an undo, the reply names the edits in the way and changes nothing. If they are all the session's own, the reply's `conflict.undoTogether` has the `entryId` and `withEntries` to pass to `history_undo`, which undoes them together. Each edit gets its own undo in the history, and passing those undos' IDs to `history_redo`, newest first, brings the edits back. A session never undoes another author's edit. Reuse the same `requestId` to retry an undo or redo whose reply was lost.

`timeline_view` takes `frame`, or `frames` for up to eight, and returns one JPEG per frame, each followed by a line such as `Frame 30 (1.000s)`. Pass `expectedRevision` from a read or edit to inspect that revision. If the timeline changes during capture, `timeline_view` refuses the whole request so frames from different edits cannot be compared by mistake. Both `timeline_view` and `export_frame` wait for the frame's LUTs to load before capture. `width` scales the images down; a few hundred pixels is enough to check layout, text and timing. Small views are also much quicker. Cutroom makes a smaller editing copy of each video in the background, up to 540 pixels on its shorter side, such as 960x540 for 1080p. Once a copy is ready, a view no wider than it reads the same frame from the copy and ends with a line such as `Read from smaller editing copies: assets/talk.mp4. Pass source: true for the original files.` Without that line, every video came from its original file. Fine detail is softer in a copy, most of all where a clip is zoomed in, so pass `source: true` to judge sharpness or small text. Transparent, HDR and HEVC video, cutouts, videos inside scenes, and videos whose own style sets no width and height always come from the original. `levels: true` adds a line after each frame with what the editor's RGB parade shows, read from the full-size frame and the original files: each channel's 1st, 50th and 99th percentiles and mean from 0 to 255, as `{"levels": {"red": {"p1": 12, "p50": 122, "p99": 216, "mean": 118.5}, "green": {...}, "blue": {...}}}`.

The preview never loads media from the web. `web_media_list` lists each video, sound, image, font and stylesheet the project loads from a web address, how many times it is used, whether a script names it, and why its last download failed. Google Fonts text families are left out because Cutroom embeds them. Pass the addresses you want to `web_media_download`. It always asks first and names the sites, copies the files into `assets/`, and points every use at the copies as one undo step, including addresses written whole in scripts. It returns at once: poll `web_media_list` until `download` is `null`. An address that fails stays as it was and lists its `problem`. `blocked` marks addresses on this computer or its network, and addresses without https, which are never downloaded. `web_media_cancel` stops a download and leaves the project as it was. `timeline_view` draws a frame without a clip whose file is on the web and adds a line such as `Not downloaded on V1: https://example.com/take.mp4 is on the web and draws nothing in this frame. Get it with web_media_download.` A web video inside a scene is an error until it is downloaded, and `export_frame` refuses a frame that shows either.

When a composition's script fails to load or run, `timeline_view` returns an error with the file and message instead of a frame; the editor shows the same error in its header. A missing media file is not an error: the frame draws without it and adds a line such as `Media offline on V4: assets/take.mp4 is missing and draws nothing in this frame.` A file that is present but cannot be decoded, or a missing file inside a scene, is an error. Fix the source and ask again.

`timeline_check` looks over a finished edit for mistakes on screen and changes nothing. It draws a frame for each title and graphic, together with whatever shares the screen, and returns `problems`: `text_cut_off` for text that runs more than 8 pixels past an edge of the frame, `text_overlap` for two pieces of text on top of each other, and `empty_picture` for a stretch with nothing on any enabled video track. Each has `clipIds`, the timeline frames `from` up to `to`, a `frame` that shows it, and a `message`. Scenes are looked at in three places, and text that only moves across the edge or past other text inside one is left out. A timeline that needs more than 200 frames is sampled, and `checkedFrames` is then below `neededFrames`. The Export dialog lists the same problems.

`timeline_joins` measures each place sound starts or stops on a track and changes nothing. A join is a cut between two heard clips, or a clip edge beside empty time; a razor point that plays straight on is not listed. For the clip that ends (`out`) and the one that starts (`in`) it gives `levelDb`, the source's peak in dBFS over the 40 ms nearest the edge; `word`, the transcript word the edge passes through, with `lostMs`, how much of it that clip no longer plays; and `gapMs`, the pause it keeps before its nearest word. `silenceMs` adds those pauses and any empty time between. A source whose waveform is not ready gives `levelDb: null` and `peaks: "peaks building"`. Without a transcript, `word` and `gapMs` are null. The reply counts every join in `from`/`to` and lists only flagged ones: `word` when an edge cuts through a word, `loud` when a side is above -40 dBFS at the edge. `all: true` lists every join. Joins come 100 to a page.

## Approvals

Cutroom tells the agents it starts which of its tools may run without asking, by what a call can change:

| Asks                                            | Tools                                                                                                                                                                                                                                                                      |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Never                                           | Every tool that only reads, and queue bookkeeping that changes no project file: `review_claim`, `review_complete`, `review_block`, `review_release` and `timeline_destinations`.                                                                                           |
| Until you choose **Always allow Cutroom edits** | Every other tool that changes the project, including `review_withdraw`, which cancels a request you made.                                                                                                                                                                  |
| Always                                          | `project_create`, `project_import`, `project_duplicate`, `media_import`, `web_media_download`, `lut_import`, `library_add`, `matte_download`, `export_start` and `export_cancel`: they create a project, reach files outside it or the network, or start or stop a render. |

Your own native ask rule for a Cutroom tool still wins. Shell commands, native file tools and other MCP servers keep the agent's own permissions. Outside MCP clients decide for themselves.

A timeline approval lists the commands in order, with clip names and timecodes when the composition is open, and frame counts otherwise. Overwrite approvals show the destination tracks and range. **Details** shows the exact request.

## Project format

`project_create` requires `name`. The optional `width`, `height` and `fps` default to 1920 × 1080 at 30 fps. Width and height are even, 240 to 7680 pixels, up to 7680 × 4320 in total. Pass FPS as integers, such as `{"num":60000,"den":1001}` for 59.94 fps. The new timeline is empty; its clips set its length unless you pass `duration` in seconds. With a `duration`, clips fill that time, and the timeline gets longer once one ends after it. Whatever they leave empty at the end stays black.

To change a timeline's format, read its `revision` from `timeline_read`, then pass it as `expectedRevision` to `timeline_format_preview` with `format: {width, height, fps}`. The preview writes nothing and returns `movedEdges` and `maxShiftMs`, or names the timing that cannot fit. Each timeline has its own format: pass `composition` to both tools for one other than `index.html`, such as a vertical copy made with `timeline_duplicate`. Scenes in folders refuse it. Apply it with one `timeline_edit` command such as `{"type":"setFormat","width":1080,"height":1920,"fps":{"num":60000,"den":1001}}`. Clip edges snap to the nearest new frame, ties to the later one, so clips that touch still touch. An end moves in where no source is left to play. A sound that plays to the end of its file keeps the last partial frame unless a cut or transition needs it or it is the linked sound of a video. Media keeps its source timing, with two exceptions of up to half a frame: a clip that snaps earlier than its file begins moves its source along with linked clips and other pieces of the same take, and a sound of a second or less, used whole, keeps its first sample unless it is the linked sound of a video. Transitions change length to fit, to at least one frame. The reply carries the full timeline, and the change is one undo step.

`{"type":"setMotionBlur","motionBlur":"subtle"}` blurs fast-moving elements along their path over a whole timeline, in playback and export. `motionBlur` is `"off"`, `"subtle"` or `"strong"`. `timeline_read` returns `timeline.motionBlur`, left out when it is off, or `"custom"` for settings written by hand in the source; the command replaces those. A paused frame stays sharp in the viewer, and so do `timeline_view` and saved frames. Exports take longer while it is on; an MP4 slows down only for the frames around each fast move, which `captureNotes` lists. Scenes refuse the command, because they take motion blur from the timeline they play in.

## Timeline

A project's timelines are its root-level compositions. `index.html` is the main one, and `project_read` lists them all as `timelineFiles`, `index.html` first.

`timeline_create` takes `projectId` and an optional `name` without `.html`. It adds an empty timeline at the main timeline's size and frame rate. For example, `name: "Intro"` creates `Intro.html`. Omit `name` for `Timeline 2`, `Timeline 3` and so on. Use the returned `composition` with `timeline_read` and `timeline_edit`.

`timeline_duplicate` copies a `composition` (`index.html` by default) with its tracks, markers, In and Out, view settings, transcripts and captions, and returns `{ composition, historyId }`. Its `name` defaults to `<name> copy`, and a taken name gets the next number. Duplicate before a risky experiment and edit the copy.

`timeline_rename` takes `composition` and `name`; tracks, markers, In and Out, view settings, transcripts, captions, review notes and any timeline that plays it as a scene follow the new name. It refuses `index.html` (400), a name in use (409) and a timeline being exported (409). [Details](editing.md#timelines).

Keep root timelines to clip markup and timing data, the starter stylesheet and the local GSAP script tag. Set clip style and motion with `timeline_edit`, and add fonts with `fonts_add`. Put custom stylesheets, scripts and event handlers in a scene under `compositions/` and place it as a clip. A clip with layout inside it, such as a heading in a `<section>`, plays and exports, but reads better as a scene too. `project_lint` lists this advice as notes, not warnings, so a stock HyperFrames folder lints as `hyperframes lint` does.

`project_lint` reports `unreadable_audio` once per recording and timeline when an audio clip uses a video with no readable sound. The finding names the first affected clip. To keep only the picture, use `unlink` before `remove` on the audio clips.

`project_lint` also warns, on a timeline, about edits that read as mistakes, each message naming the timecode: `sliver_gap` for one to three empty frames between clips on a track, listed once per gap with the clip after it; `scene_flash` when a layout shows for one to three frames beside a cut because a scene change misses it; `scene_head_cropped` when a scene's camera box cannot show a head box set with `setSource`, once per file and scene with how many pieces share it; and `scene_empty_lead_in` when a run of Camera half pieces starts more than 0.25 s before a clip on a higher video track appears over it, or nothing does. Adjustment layers and captions do not count as that graphic. `captions_out_of_date` names each transcript whose captions don't match the words its timeline plays or its picture size, with the `captions_edit` call that updates them. Captions on a locked track, or one with sync lock off, are left out, so lock the track of captions you timed by hand and want kept as they are.

When `timeline_edit` moves a clip, it moves the start times of the page's GSAP animation of that clip with it, where it can be sure of them; see [Timeline commands](editing.md#timeline-commands). Nothing else in your script changes. Cutting a clip that the page's styles or tweens name by ID adds what the second piece needs to look and move the same, or refuses with the reason; see [Cutting clips your code names](editing.md#cutting-clips-your-code-names). When a clip moves and its animation can't follow, the server sends the MCP caller a `notifications/message` warning from logger `cutroom.animation` with `event: "animation-left-behind"`, `projectId`, the originating `requestId`, `revision`, `composition`, and the clips' ids and labels. When you make such an edit in the editor, your tab shows a notice with **Ask agent**, which adds a review note. Detection is best-effort. Put bespoke animation in a clip-local scene instead, as [Animated titles](#animated-titles) shows.

Each edit reply ends with a sentence saying what the edit did, such as "Extended still.png by 1 s", which the agent panel shows as the call's row. An optional `label`, up to 120 characters, follows it as `Agent label: "..."` and names the edit in history. Without one, the edit is named from its commands, such as "Moved 15 frames right".

Timeline edits use frames at the composition's fps. Pass the `revision` from `timeline_read` as `expectedRevision` with the same `projectId` and `composition`. A duplicate needs its own read, even when all its clips match. Each edit returns the next revision and what changed, so you can keep editing without reading again.

```json
{
  "revision": "…",
  "composition": "index.html",
  "changes": {
    "clips": {
      "added": [
        {
          "id": "caption-tail",
          "start": 120,
          "duration": 60,
          "…": "other clip fields"
        }
      ],
      "changed": [{ "id": "caption", "duration": 60 }],
      "removed": ["rule"]
    },
    "markers": { "added": [{ "id": "beat", "frame": 30, "…": "every field" }] }
  }
}
```

`changes.clips`, `changes.tracks`, `changes.markers` and `changes.authoredAudioGroups` list `added` objects, `changed` fields by ID or track index, and `removed` IDs or indexes. Added clips include razor pieces, inserts and pastes. Empty groups are left out. `changes.range`, `changes.duration`, `changes.main` and `changes.look` appear when the In/Out range, length, Main bus or look changes. `skippedClips` names clips an auto-select razor left whole, and `warnings` names clips that track gain skips.

`timeline_read` takes optional `from` and `to` frames (half-open) and `tracks`, a list of track indexes, and returns the matching clips and the markers in that range. Tracks, audio groups, the range, duration and revision always describe the whole timeline, and the revision is valid for an edit anywhere. When an unfiltered read's clips pass 64 KiB of JSON, about 120 clips, it returns `timeline.clipSummary` instead: the clip count, and each track's count, first start (`from`) and last end (`to`). Then read windows, such as `{ "tracks": [0], "from": 0, "to": 600, "replyFormat": "compact" }`.

Both tools take `replyFormat`. For reads, `"auto"` (the default) gives full clips under 64 KiB, and past that a summary for an unfiltered read or compact clips for a filtered one; `"compact"` asks for compact clips. For edits, `"auto"` returns the full delta, then a compact one, and when neither fits, the revision, `changeCounts` and `addedClipIds`; read the affected windows for details. `"compact"` and `"legacy"` edits return every detail, and `fullTimeline: true` or `setFormat` returns the whole timeline.

Compact clips leave out null fields. Read a missing `playbackRate` as 1, `hasAudio` and `adjustment` as false, `enabled` as true, `fadeIn` and `fadeOut` as 0, `style` as `{}` and `fx` as `[]`. A `changed` entry always gives the new value, such as `opacity: null` or `fx: []`. Compact edits group 16 or more clips whose only change is the same shift: `changes.clips.shifted: [{ "by": -30, "ids": ["shot-2", "shot-3", "…"] }]` means each listed clip starts 30 frames earlier. Each ID is in `shifted` or `changed`, never both.

A batch applies in order and atomically: if one command cannot apply exactly, the reply names its index and error code, and nothing is written. `timeline_edit` names its commands, and `timeline_commands` gives their fields and notes. Name several in one call, such as `{"commands": ["insert", "trim"]}`. [Editing behavior](editing.md#timeline-commands) describes the ripple, link and lock rules.

For example, this razors every unlocked auto-select track at frame 90 and ripple deletes the first half of a linked clip:

```json
{
  "projectId": "…",
  "expectedRevision": "…",
  "label": "Cut the intro",
  "commands": [
    { "type": "split", "at": 90 },
    { "type": "remove", "clipIds": ["talk"], "ripple": true }
  ]
}
```

New pieces get ids no clip in the project has had, such as `talk-k7q2xa`. To edit a piece in the batch that cuts it, name it with `ids`, a list per source clip in cut order (a ripple through several ranges cuts last range first): `{ "type": "split", "at": 90, "ids": { "talk": ["talk-end-q3x8"] } }`. A name ever used in the project, even by a deleted clip, is refused with `duplicate_id`.

Gap, slip, slide and link edits, each one undo step:

```json
[
  { "type": "closeGap", "track": 0, "at": 95 },
  { "type": "closeGaps" },
  { "type": "removeRange", "from": 300, "to": 342, "ripple": true },
  { "type": "join", "from": "talk", "to": "talk-k7q2xa" },
  { "type": "slip", "clipId": "talk", "by": 12 },
  {
    "type": "slipClips",
    "clipIds": ["mic-a", "mic-b"],
    "by": -1,
    "linked": false
  },
  { "type": "slide", "clipIds": ["broll"], "by": -8 },
  { "type": "unlink", "clipIds": ["talk"] },
  { "type": "link", "clipIds": ["talk", "talk-sound"] }
]
```

The editor's Delete key removes a clip that only lies over the talk without closing the time ([Keyboard](keyboard.md)); `remove` with `ripple: true` always closes it. Otherwise the editor and MCP share one ripple rule: the edit's targets ripple, as do unlocked tracks with `syncLock` on. Read `syncLock` in `timeline_read` and change it with `setTrack {index, syncLock}`. A range delete or lift is aimed at its picture: the lowest video track it cuts with that picture's linked sound, or the lowest track it cuts when it cuts no picture. A scene that spans the range is cut like footage when it plays video or audio, itself or through a scene inside it; other scenes, titles, shapes and stills get shorter and stay one clip. `timeline.footageScenes` in `timeline_read` lists the first kind by `src`. An element that holds a video, or sound and no text, is cut like footage too, and has `holdsFootage` in `timeline_read`. The reply's `rippleCuts` lists each other track cut, and for `remove` a target's own track when another clip on it was cut, with its index, name, number of places and frames removed, and the reply and Changes row say so, such as "also cut Voiceover in 23 places". A ripple `trim` or a slower `setTiming`/`setSpeed` that lengthens a clip lengthens what plays across its old edge on other tracks instead of cutting it, and names a track where it leaves a gap, such as "left a gap on V2 in 1 place". It never plays words cut from a file's script on those tracks: it leaves that time empty, and `notices` names the tracks. Locked tracks keep their clips and timing.

A ripple refuses with `unsupported` if it would remove a whole clip outside its targets, such as "Would also remove 72 clips on V1, A1. Select them too, or lift with X.", and the refusal's `clipIds` names those clips:

- For `remove`, add them to its `clipIds`, or send `ripple: false`. When long clips in the command cause it, such as a music bed sent with a shot, `reason` is `long_selected`, the message says "because music.wav is selected", and `clipIds` names those long clips: drop them instead. Otherwise `reason` is `removes_clips`.
- A shortening ripple `trim`, or a faster `setTiming`/`setSpeed`, gives the same refusal. Remove or move those clips first, or trim with `ripple: false`.
- A ripple `removeRange` can remove whole clips on unlocked `autoSelect` tracks, but not on tracks that only follow through `syncLock`. To exclude a track from the ripple, turn both switches off. Cutroom refuses a lift that leaves a linked partner behind or a ripple that breaks linked sync.

A [Script cut](editing.md#script) with `transcript_edit` ripples the same tracks as a range delete, but it can shorten a spanning shot or music bed at the tail instead of splicing it. Link separate audio to the take if it must cut in sync. Restore can extend a neighbouring piece, insert a separate piece, or put back a take that Script cut whole. The reply ends with the Changes row's sentence, such as "Cut script words, also cut A2 in 1 place".

`closeGap` closes the gap around a frame on a track and refuses if a participating clip is in the gap. `closeGaps` closes every gap at once and leaves those that a title, B-roll or sound plays across; `notices` gives how many and on which tracks. Generated captions follow their words through both. `removeRange` cuts the marked time on unlocked auto-select tracks and, with `ripple`, closes it on sync-locked tracks too. `removeRanges` takes several ranges in one command, each in the frames before the edit; with `ripple`, pass clip IDs in `shortenThrough` to trim their tails instead of splitting them where they span a whole range. `join` puts a razored clip and its linked partners back together when the second piece continues the first's source unchanged. `slip` shows later source with a positive `by`, with linked partners unless `linked: false`. Use `slipClips` for a selection. All sources shift by the same number of frames, once per clip even if both partners are named. A locked track or too little source on one clip stops the entire edit. `slide` moves clips between their neighbours, which trim to follow. Both refuse with how far the clip can go, and keyframes and volume points follow slipped content. A slide never passes a neighbour, even when the clips would land in empty space; `move` with `mode: "place"` changes their order.

A clip that plays out of sync carries `syncOffset` in frames. Positive means late and negative means early. Linked picture and sound compare to each other. In a [synced take](#sync-by-sound), other files compare to the linked camera, even when its sound is part of the video clip. To realign one clip, set `linked: false` and move it by `-syncOffset` or slip it by `syncOffset`.

`roll {from, to, by}` moves the cut between adjacent clips by a signed number of frames. `swap {from, to}` exchanges adjacent clips without changing their lengths and refuses cuts with a transition. Both, and `trim`, include linked partners unless `linked: false`. For a J or L cut on a synced take, send one `roll` with `linked: false` per sound cut, all with the same `by`, in one `timeline_edit`: the sound moves and the picture stays, as an Alt-drag does. `trimPlayhead {clipIds, edge, at, ripple}` trims clips on several tracks to the playhead. Ripple refuses edits that would break linked sync.

`freeze {clipId, at}` inserts a two-second still of the source frame at `at`, which must fall strictly inside the clip, and ripples the affected tracks; sound pauses through the still. With `mode: "replace"` it holds that frame for the clip's original length instead, keeping its position, linked audio, fades, transform and keyframes. Undo and redo include the generated PNG.

`timeline.tracks` includes empty tracks, and emptying a track keeps it and its settings. Use each track's `index` to target it; V1 and A1 are display labels within each kind. `setTrack` changes a track:

- `role` on an audio track (`dialogue`, `voiceover`, `music` or `effects`, or `null` to infer it from the clips) sets how its waveform draws and its role in a DaVinci Resolve export. A video track refuses it with `track_kind`.
- `volume` is linear gain (1 = 0 dB) on top of every clip on the track, up to +12 dB: `{ "type": "setTrack", "index": 2, "volume": 0.125 }` turns a music track down 18 dB however many pieces its bed is cut into. A clip already in an authored audio group skips track gain and reads a `trackGainWarning`; tell the user, especially when you turn the track down to zero. Mute and solo still apply to it.
- A nested timeline or scene has no sound clip of its own, but its clip's `volume`, fades and volume points and its track's `volume` and `muted` apply to everything that sounds inside it, on top of the settings in there. A sound inside keeps its own fades at its own ends: a clip that ends before the sound does stops it there, at the level it has reached, so give the clip a `fadeOut` to fade it. Another track's solo silences it. The preview, WAV and video exports and the loudness reading all follow them.
- `fx` sets the track's effect chain, as [Audio effects](#audio-effects) describes.

`{ "type": "removeTrack", "index": 0 }` removes an unlocked empty track. An occupied track refuses with `unsupported`, a locked one with `locked`. Other tracks keep their indexes.

`timeline_read` and `review_list` report current times after a ripple edit moves picture, or sound on an audio-only timeline. Markers and review notes inside a deleted range move to the join. A note there has `footageRemoved: true` and keeps its review status. Restoring the matching source moment on the same track at the join clears the flag. The saved annotation retains its original time.

`setMarker` adds a marker or changes one, and `removeMarker` deletes it. `color` takes the stored names, which the editor shows as other colours: `blue` and `cyan` show grey, `purple` violet, `pink` and `red` rose, and `yellow` teal; `green` is green. For a teal marker send `{ "type": "setMarker", "frame": 300, "name": "Intro", "color": "yellow" }`. `"teal"` is refused. [Markers](editing.md#timeline).

### Placing media

If new audio crosses the end of the picture, `timeline_edit` keeps it whole and returns a notice and `audioTail: {clipIds, pictureEnd}`. To end it with the picture, send a separate `trim` for each listed clip with `edge: "end"`, `to` set to `pictureEnd` and `linked: false`. Send the trims together for one Undo.

If a new video or image hides captions that would otherwise show, `notices` says from when, such as `Covers the captions from 00:00:03:15.` To show them, `move` the clip to a free video track under the captions.

`insert` places a clip. Its `mode` defaults to `"place"`, which refuses overlaps; pass `"overwrite"` to replace what is there, or `"insert"` to split and shift unlocked tracks. (Drops in the editor default to overwrite.) To place part of a file, give `clip.mediaStart` in source seconds and `clip.duration` in timeline frames: `{ "type": "insert", "mode": "overwrite", "track": 0, "at": 240, "clip": { "kind": "video", "src": "assets/interview.mp4", "mediaStart": 2, "duration": 90 } }` places three seconds from two seconds into the file on a 30 fps timeline. A range past the end of the file is refused with `out_of_bounds`. Omit both `mediaStart` and `duration` to place the same pictures as a Media drop, with their linked sound. For example, a four-second recording with picture from 0.5 to 2.5 seconds places 60 frames at 30 fps. Supply only `mediaStart` to start there and run to the end of the picture. With an explicit duration, `mediaStart` defaults to zero. Audio and voiceover clips include the frame containing the last sample by default. A sound shorter than a frame takes one frame. A scene takes its own length, an image or title five seconds and an adjustment layer three. The reply's `notices` lists the lengths Cutroom chose.

`track` is a track index: `audio` and `voiceover` go on an audio track, everything else on a video track. An index with no track yet makes one of the right kind. A video's own sound is linked to it, but a sound effect you place under a shot is not. Send `link` with both clips so they move together.

`source_marks` takes a media `path` and returns its saved `{ in, out }` in source seconds, Out exclusive, `null` where unmarked, with `identity.duration`, the file's length (five seconds for a still). Use `videoRange.in` and `videoRange.out` for unmarked ends when present. Otherwise use zero and `identity.duration`. Pass In as `clip.mediaStart` and convert the length to frames for `clip.duration`. Marks are per project and file, outside undo history, and reset when the file's size or length changes.

Video with sound becomes a muted picture and a linked audio clip. Overwrite replaces only the overwritten pictures' linked sound, on each of their tracks. The new sound goes on the first of those tracks with no other clip in that interval. If there is none, it goes on the first unlocked audio track that holds only linked picture sound and is free over the whole clip. Cutroom adds one if needed. A locked partner track refuses the edit. Silent video and `clip.muted: true` place picture only. `linkedAudio.id` names the new sound clip, and `linkedAudio.track` explicitly targets an audio track. In overwrite mode, that replaces every covered frame on the named track. A video track is refused with `track_kind`.

`timeline_destinations` reads or sets the tracks Insert, Overwrite and the Media menu place on: `{ video, audio, videoEnabled, audioEnabled }`. Pass `video` or `audio` to choose a track and `videoEnabled` or `audioEnabled` to turn a kind off or on; turning one off keeps its track. The open editor follows at once. `timeline_edit` never reads these settings, so follow them yourself: with both on, insert on `track: <video>` with `linkedAudio: { track: <audio> }`; with audio off, set `clip.muted: true`; with video off, insert `kind: "audio"` from the same file on `track: <audio>`.

`timeline_copy` takes `clipIds` and `expectedRevision` and returns `{id, clips}` with every linked partner included. The copy holds the source as it was through later cuts, edits and timeline switches. Until restart, the server keeps the last 32 copies across all projects and the latest copy from each of the 32 projects you or your agents copied from most recently. Copying repeatedly in one project leaves the latest copies in your other active projects available. Source-restricted clips are refused by name.

Paste with `{ "type": "paste", "clipboardId": "<id>", "at": 120 }`: the earliest copied clip starts at `at` and the rest keep their timing and tracks. The default `mode: "overwrite"` clears each copied interval on its own track, and linked sound routes as a media drop does. `mode: "insert"` opens the copied span once, splitting and shifting unlocked tracks. `mode: "restore"` opens it as a Script restore does, so music and B-roll playing there play on instead of splitting. New clips get fresh ids, and `ids` names them as it does for razor pieces. Each paste is one undo step. For Cut, copy, then `remove` with `ripple: false`. Pastes stay in the same project. A timeline at another frame rate takes the clips as `setFormat` would retime them, so a copied clip shorter than one of its frames refuses the paste. Relative media paths are rebased for the destination folder. A clip in an audio group the destination lacks returns to track mixing.

### Clip properties

`setClipsEnabled` turns all the named clips on or off in a single command. For example, `{ "type": "setClipsEnabled", "clipIds": ["shot", "shot-sound"], "enabled": false }` leaves both clips in place and skips them during playback and export. Name each partner to change. A locked track or a scene that controls a clip's placement prevents the whole edit.

`setClip` sets a clip's properties, each change one undo step. The inspector uses the same commands.

Use `setClips` to apply the same changes across a selection. For example, `{ "type": "setClips", "clipIds": ["wide", "close"], "scale": 1.25 }` scales both shots. You can set position, scale, rotation, crop, opacity, blend mode, mask, keyframes, grade, region, gain, fades and audio effects. Name sound clips explicitly to change them. If a clip is locked or incompatible, the whole edit is refused.

- `x` and `y` are offsets in composition pixels from where the clip is authored, positive right and down. `null` or 0 clears one. Linked audio has no position.
- `scale` sets both axes and `scaleX` or `scaleY` one, from 0.01 to 100; `rotation` is degrees clockwise; `crop` takes any of `top`, `right`, `bottom` and `left` in pixels of the clip's own box, and a shadow follows the cropped edge. All work about the clip's centre, and reads return `null` when unset. `{ "type": "setClip", "clipId": "talk", "scale": 1.1 }` is a 110% punch-in; `{ "type": "setClip", "clipId": "cam", "scale": 0.3, "x": 600, "y": -300, "crop": { "left": 200, "right": 200 } }` is a cropped picture-in-picture. A value Cutroom cannot read exactly, such as `var()` or a 3D rotation, is kept, and `sourceRestrictions.transform` says why scale, rotation and crop edits are refused.
- `opacity` is 0 to 1; `null` removes it.
- `fadeIn` and `fadeOut` fade a clip's sound, in frames. Clips without sound, such as a silent video, an image or captions, refuse them. A nested scene takes them for the sound inside it. `data-fade-in` and `data-fade-out` in the source are the same sound fades, and `project_lint` reports `fade_without_sound` where they do nothing.
- `pictureFadeIn` and `pictureFadeOut` fade the picture of a video, image or `composition` clip, in frames: from and to black on the lowest track, over the picture beneath on a track above. 0 clears one. Linked sound keeps its own fades, so set both where you want both. Reads leave them out where there is none. Fades that do not fit the clip together are refused with the longest that does, and an edge with a transition refuses one. Fade a title with its entrance and exit, and an adjustment layer with its own timing. In the source a picture fade is `data-transition-in="dissolve"` with `data-transition-in-duration` and no `-align`.
- `audioMuted: true` mutes a video's own sound and keeps its picture, gain, fades, effects and automation. `false` plays it again. The file keeps a plain `muted` with `data-cutroom-audio-muted`. Only videos with their own sound accept this command. `timeline_read` also reports `audioMuted: true` for `<audio muted>`. Remove that attribute in the source to hear the clip.
- `text` replaces a text element's words, with each newline written as `<br>`: `{ "type": "setClip", "clipId": "headline", "text": "Spring\nlaunch" }`. It is refused with `unsupported` when `sourceRestrictions.text` gives a reason, such as markup inside the text or a script that writes it. Empty text is refused; remove the clip instead.

A composition's own animation can override position, scale, rotation and crop. The values still save; check with `timeline_view`. The editor warns in Transform and Text when what it draws differs from the saved value.

`setTiming` sets a constant `playbackRate` or `mediaStart` in source seconds. A new rate keeps the source span, resizes linked clips unless `linked: false`, and ripples later time. Volume points, effect automation and keyframes move with the footage, so a muted word stays muted; fades keep their length in frames. Keyframes land on whole frames: faster and back can leave one a frame or so off, and keyframes that would share a frame are kept one frame apart. Where there is no free frame for one, as in a dense recorded move, it is dropped so the rest stay on the footage. `setFormat` does the same. Undo restores them exactly. A speed ramp (`setSpeed` with `points` or `preset`) moves them the same way, and since it keeps the clip's length, points can end up past the clip's end, where they wait for a later speed change.

To change several shots in one edit, use `{ "type": "setPlaybackRate", "clipIds": ["intro", "interview", "outro"], "playbackRate": 1.25 }`. Each linked group follows its first named clip once. The order and ripple rules match individual `setTiming` edits. Send the shots in timeline order for the fastest result on a continuous sequence.

A new constant speed on a video clip over a video or scene on a lower track, such as B-roll over a talking head, resizes it in place and moves nothing else. If a slower one would run into the next clip on its track or its linked sound's, it ripples, and `notices` names the tracks it opened. A still, title or shape underneath is only a background, and footage over just that ripples as usual.

`setSpeed` sets a clip's speed with its linked partners unless `linked: false`. Give one of `speed`, `points` or `preset`:

```json
{ "type": "setSpeed", "clipId": "broll", "speed": 0.5 }
{ "type": "setSpeed", "clipId": "broll", "points": [{ "frame": 0, "speed": 1 }, { "frame": 90, "speed": 0.25, "ease": "hold" }] }
{ "type": "setSpeed", "clipId": "broll", "preset": "slow-mo-hit", "at": 96 }
```

`points` replaces the ramp. Frames are clip-local, and `ease` (`linear`, `ease-in`, `ease-out`, `ease-in-out` or `hold`) shapes the change to the next point; two points on one frame are refused. A ramp keeps the clip's length and first source frame. A ramp that runs past the end of the source is refused with how much the point can take, such as "runs past the end of its source at frame 283; the most the point at frame 270 can take is 174%". `preset` is `speed-into-cut`, `speed-out-of-cut`, `slow-mo-hit`, `speed-through` or `ease-in-out`; `slow-mo-hit` slows to 25% at `at`, a clip-local frame (the middle by default), and `notices` says when the source forces a gentler hit. `speed` on a clip without a ramp is `setTiming.playbackRate`; on a ramp it replaces the ramp with that constant speed at the clip's length. `speed: 1` resets. Compositions, captions included, refuse every speed but `speed: 1`, and refuse that too when the reset would shorten the clip. A ramped clip reads `speed: {points}` and `sourceOut`, its last source frame, and ignores `playbackRate`. Describe a ramp to the user in their words, such as "slowed to 25% on the punch". [The rules](editing.md).

Reads include `agentChanges`, clips with agent highlights, and `agentMarks`, where a ripple edit closed. Each mark has a `frame` and `label`, and for a range delete or Script cut, `length` in frames and the `words` it cut. The frame follows later ripple edits. The length still describes the original cut. Marks inside ripple-deleted ranges disappear. Edits without a ripple leave cut marks in place. A read filtered by `from`/`to` or `tracks` lists only the changed clips it returns and the marks between those frames, and a `clipSummary` gives `agentChangeCount` and `agentMarkCount` instead. `clipEdits: true` adds the recent edit ledger behind them.

### Audio buses and Main

`{ "type": "routeAudioGroup", "clipIds": ["dialogue-1", "dialogue-2"], "group": { "label": "Voices", "volume": 0.5 } }` creates a bus and routes both clips to it in one undo step; omit `volume` for unity. The new group ID comes back in `changes.authoredAudioGroups.added`. Pass an existing group ID as `group` to join it, or `null` to return to track mixing. The clips must have sound and sit on unlocked tracks.

A clip's `authoredAudioGroupId` is its bus. `timeline.authoredAudioGroups` lists every bus, as the mixer shows them:

```json
{
  "id": "voices",
  "label": "Voices",
  "volume": 1,
  "muted": false,
  "solo": false,
  "members": 2,
  "fx": [{ "id": "n1", "type": "compressor" }],
  "automated": true
}
```

`volume` is linear gain, `members` counts the clips routed to it, and `automated` means an automation lane drives its gain. `setAudioGroup` changes only the fields it names: `{ "type": "setAudioGroup", "group": "voices", "label": "Dialogue", "volume": 0.5, "muted": false, "solo": true, "fx": [{ "preset": "voice-clean" }] }`. `fx` replaces the whole chain, and `"automation": null` clears the bus's lanes. Name the bus by `group`, or by `clipId` for the bus a clip plays through, with `expectedGroupId` to refuse the edit if the clip has been rerouted since. `{ "type": "removeAudioGroup", "group": "voices" }` deletes a bus and returns its clips to track mixing. A muted bus silences its members. While any track or bus is soloed, a clip sounds when its track or bus is soloed, and mute wins. Edits are refused when a member is on a locked track or the bus has a `sourceRestriction`. Editing a bus in a reused scene changes every instance.

`timeline.main` is the master bus: `{ "volume": 1, "fx": [...] }`, left out at unity with no effects. `{ "type": "setMaster", "volume": 0.8 }` sets Main gain, from -60 to +12 dB, and `fx` replaces its effect chain. `main.sourceRestriction` explains when Cutroom cannot read the root's effect chain.

### Volume automation

A clip with sound can carry a volume envelope, which the editor draws as points on its gain line. Reads give it as `automation: { "volume": [{ "frame": 90, "gain": 1 }, { "frame": 150, "gain": 0.25 }] }`: clip-local frames, and gain as a linear level on top of the clip's own gain, so 1 changes nothing and 0.25 is -12 dB. The level holds before the first point and after the last. A point with a curve, a Hold or more precise timing or gain also carries `shapeFrom`. Keep it when writing the points back to preserve the original shape and precision. `lanes` names any effect-parameter lanes, and `automation` is `null` when there are none.

```json
{
  "type": "setClip",
  "clipId": "music",
  "automation": {
    "volume": [
      { "frame": 0, "gain": 1 },
      { "frame": 90, "gain": 1 },
      { "frame": 105, "gain": 0.25 }
    ]
  }
}
```

`setClip.automation.volume` replaces the envelope with the points given, in any order. Points start straight runs by default. Add `"shapeFrom": 0` to a point to keep the original first point’s curve to the next point, including a Hold. The index counts from zero in the envelope before the edit. Two points on one frame are refused, as is an envelope on a clip without sound. `[]` removes the volume envelope and keeps effect automation, and `automation: null` removes both. The envelope moves with the clip. A tail trim keeps it; a razor or head trim keeps the level at the cut but drops points before the new first frame.

### Audio effects

A clip with sound, and a track, carry an effect chain in `fx`, in signal order. Reads list each effect as `{ "id": "n2", "type": "limiter", "params": { "limit": -6 } }`, leaving out parameters at their defaults; `enabled: false` marks a bypassed effect, `label` its name, and `preset` the preset that added it. `setClip.fx` and `setTrack.fx` take the whole chain:

```json
{
  "type": "setClip",
  "clipId": "voice",
  "fx": [
    { "job": "reduce-mud" },
    { "type": "limiter", "params": { "limit": -3 } }
  ]
}
```

This reads back as `[{ "id": "n1", "type": "peaking", "label": "Reduce Mud", "params": { "frequency": 250, "gain": -3, "q": 1.2 } }, { "id": "n2", "type": "limiter", "params": { "limit": -3 } }]`.

An entry is an effect, `{ type, params, enabled, label, id }`, a preset, `{ preset }`, which adds that preset's effects, or a job, `{ job }`, described below. An entry naming an existing `id` of the same type keeps what it leaves out, so `{ "id": "n2", "type": "limiter", "enabled": false }` only bypasses that limiter. `[]` removes every effect. Types are `gain`, `peaking`, `lowshelf`, `highshelf`, `highpass`, `lowpass`, `compressor`, `limiter`, `truepeak`, `gate`, `denoise`, `saturate`, `bitcrush`, `pitchshift`, `delay`, `chorus`, `phaser` and `reverb`. Presets are `voice-clean`, `voice-broadcast`, `voice-warm`, `rumble-cut`, `room-gate`, `boom-tame`, `harsh-tame`, `telephone`, `radio-am`, `megaphone`, `lofi-tape`, `pa-system`, `intercom`, `doofus-worble`, `chipmunk`, `giant`, `monster`, `room-tight`, `room-natural`, `hall`, `slap-echo` and `dub-throw`. A parameter out of range is refused with the effect's range. A chain holds up to 32 effects. A track's chain processes every clip on it except those with `trackGainWarning`. A clip whose authored chain Cutroom cannot read is refused, and `sourceRestrictions.fx` says why.

A job adds one `peaking` effect set for a common problem and labelled for it, as the first rows of the editor's Add effect do. Jobs are `tame-boominess`, `reduce-mud`, `reduce-boxiness`, `add-clarity` and `soften-harshness`, and a job takes no other fields. Each `fx` replaces the whole chain, so sending the example again leaves the same two effects, and an effect left out of the list is removed. To add a job to an existing chain, list the effects already there by `id` and `type`, then the job: `[{ "id": "n1", "type": "peaking" }, { "id": "n2", "type": "limiter" }, { "job": "add-clarity" }]` keeps both and adds `n3`, Add Clarity. Once added, a job is an ordinary effect: `{ "id": "n1", "type": "peaking", "params": { "gain": -5 } }` in the same list cuts the mud deeper. The editor's one-knob control for a compressor, gate, saturation, reverb or bitcrush has no command of its own; set those effects' `params` directly.

### Ducking and loudness

`audio_duck` lowers a `bed` clip while the voice speaks. Name the `voices`, or leave them out to use every other clip with sound over the bed. A track's role decides whether its clips are voices: `dialogue` and `voiceover` are, `music` and `effects` aren't. On a track without a role, clips named like music, a score or an effect are left out. Muted clips are never picked. The bed comes down by `depth` dB (default -12) over `attack` seconds (default 0.25) ending as speech starts, comes back over `release` seconds (default 0.6) after it stops, and stays down through short pauses. The result is volume points on the bed, multiplied into any it had, which you can drag in the editor. The reply's `measured` lists the voices and how many stretches of speech it found. When speech over a long bed needs more than the 512 points a clip can hold, the bed stays down through the shortest pauses too, and `measured.notice` says up to how long.

`audio_carve` makes room for the voice without lowering the whole bed: it cuts the bed only in the bands the voices speak in, keeping its low end and air. `bed` and `voices` work as for `audio_duck`, and `strength`, 0 to 1 (default 0.25), sets how deep and how many cuts. The cuts are peaking effects in the bed's `fx`, marked `carve`, replacing any earlier carve. The reply's `measured` gives each cut's `freq`, `gainDb` and `q`. One undo step.

`audio_loudness` measures with an EBU R128 meter. With `clipIds`, it measures the source at unity gain and replaces clip gains in one undo step, up to +12 dB. By default it sets each clip to reach `target` LUFS (default -16). A clip shorter than 0.4 seconds, the least the meter reads, is measured by repeating its sound. A silent clip keeps its gain and is left out of `measured.clips`; `measured.notice` counts them. `measured.clips` gives each one's measured loudness, true peak and resulting level.

Pass `clipIds` and `mode: "even"` to reduce loudness differences across up to 1,000 clips. Cutroom moves each clip halfway to the duration-weighted median loudness, by at most 6 dB. Clips shorter than 0.4 seconds follow the nearest measurable clip selected on their track. Include at least one measurable clip of 0.4 seconds or longer per track. Silent clips keep their gain and are left out, as above. A common trim of up to 12 dB targets -3 dBFS at the 95th percentile of sample peaks. Individual gains then come down as needed to keep peaks at or below -2 dBFS. `target` does not apply.

In even mode, each entry in `measured.clips` gives `clipId`, source LUFS `measured`, `samplePeak` in dBFS, `gainDb`, linear `volume` and resulting LUFS `reaches`. `measured.spread.before` and `.after` give the standard deviation of clip LUFS, excluding clips with no loudness reading.

If another edit changes the timeline during an audio measurement, read the timeline again before retrying. A duck, carve, loudness or sync plan only applies to the revision it measured.

For many clips, a duck, carve or loudness reply stays short: `measured` has `voiceCount` in place of `voices`, and `clipCount` with the `min` and `max` of `measured`, `reaches` and `volume` in place of `clips`. Read a clip's saved gain with `timeline_read`. `timeline_add_transitions` and `timeline_sync` shorten a long list of changes as `timeline_edit` does.

With `path`, `audio_loudness` changes nothing and measures a saved export: `lufs` (integrated) and `truePeak` (dBTP). `path` is any video or WAV `export_list` returns, however long ago it was exported. `jobId` does the same for an export that finished in the last five minutes. To deliver a mix at a loudness, pass `loudness` to [`export_start`](#export).

Without `clipIds`, `path` or `jobId`, `audio_loudness` changes nothing and measures the timeline's mix, the same figures the Mixer's Main strip shows: `lufs` (integrated), `range` (LRA) and `truePeak` (dBTP) after Main; `loudest` and `quietest`, up to three 3-second stretches above -50 LUFS as `{start, end, lufs}` in frames; and `stems.dialogue`, `stems.music` and `stems.effects` before Main, each with `lufs`, `peak` and its `tracks`. A track's role picks its stem; without one, voice and camera sound is dialogue and other sound is music. `truePeak` is the mix before the export's peak guard. Cutroom caches the sound before the bus faders; after a bus fader or Main change, it reuses that sound and measures the new mix. Scans run in the background and can take longer during playback or export.

### Beats

`beats_edit` takes a `clipId` with sound and an `edit`. `{ "action": "find" }` listens to the clip's whole file, up to 30 minutes, and saves its beats, replacing any it had. The reply gives the `bpm`, `count`, the beats in the file, and `frames`, the timeline frames of the beats that clip plays, so a cut or an insert can use them as they are. `steady: false` means the tempo is a guess, so check a few beats before cutting to them. Sound without a steady beat is refused with 422 and saves nothing.

`{ "action": "add", "frames": [75, 90] }` and `{ "action": "remove", "frames": [75] }` take timeline frames inside the clip, and `{ "action": "clear" }` removes every beat in the file. Each call is one undo step. `beats_read` returns the same `path`, `count` and `frames` without changing anything; read again after moving, trimming or retiming the clip. Beats are saved in `beats/<media path>.json`, HyperFrames' own beat file. Before saving beats, use `media_rename` to shorten filenames over 250 bytes including the extension. A rename that would pick up another recording’s beats returns 409 and leaves both files unchanged.

### Titles

A title is words on screen with a preset entrance and exit: a lower third, a name, a heading. Add one with an `insert` whose `clip.kind` is `"title"`, on a video track:

```json
{
  "type": "insert",
  "track": 2,
  "at": 180,
  "clip": {
    "kind": "title",
    "text": "Ada Lovelace\nFounder",
    "duration": 150,
    "title": { "position": "lower-left", "plate": "#000000b3" }
  }
}
```

`clip.title` takes any of these:

| Field      | Values                                                                                                      | Default      |
| ---------- | ----------------------------------------------------------------------------------------------------------- | ------------ |
| `position` | `lower-left`, `lower-center`, `lower-right`, `center`, `top`                                                | `lower-left` |
| `font`     | a family the project declares with `@font-face`, or `null`                                                  | `null`       |
| `size`     | whole composition pixels, 8 to 2000                                                                         | by the frame |
| `weight`   | `400`, `500`, `600`, `700`                                                                                  | `600`        |
| `italic`   | `true`, `false`                                                                                             | `false`      |
| `color`    | `#rrggbb`                                                                                                   | `#ffffff`    |
| `align`    | `left`, `center`, `right`                                                                                   | `left`       |
| `plate`    | `#rrggbbaa` background behind the words, or `null`                                                          | `null`       |
| `radius`   | the plate's corners: pixels, or four as in [`borderRadius`](#style), or `null` for a tenth of the font size | `null`       |
| `shadow`   | `{ "color": "#rrggbbaa", "blur": 0 to 200 px }` under the words, or `null`                                  | `null`       |
| `stroke`   | `{ "color": "#rrggbb", "width": 1 to 100 px }` outline outside the letters, or `null`                       | `null`       |
| `in`       | `{ "preset": "none" \| "fade" \| "slide" \| "scale" \| "wipe", "frames": n }`                               | fade, 0.4 s  |
| `out`      | the same                                                                                                    | fade, 0.3 s  |

If a title may cover the speaker's head, `notices` gives the title and time. This applies to new titles, changes with `setClip` or `setClips`, and titles you turn back on with `setClipsEnabled`. Cutroom uses the camera's `head` box from `setSource` when available and otherwise assumes the centre of the picture. Check the frame with `timeline_view`.

A title added in the editor with Alt+Shift+T has `"in": { "preset": "none" }` and the default `out`, so it is visible from its first frame. Send the same `in` to match its entrance.

The lower positions put the title's bottom edge 27% up a wide or square frame, above two caption lines, and 10% up a vertical one. Without `size`, a new title gets one that suits the frame: 64 px on 1920x1080, 128 px on 3840x2160, 64 px on 1080x1080 and 104 px on 1080x1920. A size you send, and the size of a title already on the timeline, never change by themselves. `font: null` uses Instrument Sans where the timeline declares it and Inter otherwise. A font no `@font-face` rule declares is refused with the declared families. New projects declare Instrument Sans, Oswald, Fraunces and Martian Mono; add others with [`fonts_add`](#fonts).

`timeline_read` returns `title` on title clips, and `timeline.fonts` lists the families `title.font` accepts. Change the look with `setClip.title`, which keeps the fields you leave out, and the words with `setClip.text`:

```json
{
  "type": "setClip",
  "clipId": "title-k7q2xa",
  "title": { "size": 72, "in": { "preset": "slide" } }
}
```

`shadow` and `stroke` are set whole, or `null` to remove. They let white words read over busy footage without a plate: `"title": { "stroke": { "color": "#000000", "width": 3 }, "shadow": { "color": "#000000b3", "blur": 12 } }`. To give several titles one look, read one title's `title` and send it as `setClip.title` for the others in one `timeline_edit` batch. `setClip.title` on another kind of clip is refused with `unsupported`. Position, opacity, scale, rotation and crop work as on any visual clip; `x` and `y` offset the title from its `position`.

The entrance starts on the clip's first frame and the exit ends on its last, through trims, moves, ripples and pastes; when they overlap, both shorten in proportion. A razor leaves the entrance on the first piece and the exit on the second, with `preset: "none"` at the cut.

A title is one text element marked `data-cutroom-title`. It must hold non-empty plain text, with `<br>` for line breaks. A title whose markup, font or attributes Cutroom cannot read reads `title: null`, with the reason in `sourceRestrictions.title`.

### Style

`setClip.style` restyles any visual clip that is not a Cutroom title: a headline, a shape, an image, a video or a scene. Fields left out keep their values and `null` removes one:

```json
{
  "type": "setClip",
  "clipId": "headline",
  "style": {
    "fontFamily": "Oswald",
    "fontSize": 140,
    "fontWeight": 700,
    "letterSpacing": 0.08,
    "color": "#ffcc00",
    "textTransform": "uppercase",
    "shadow": { "x": 0, "y": 4, "blur": 12, "color": "#000000b3" }
  }
}
```

| Field             | Value                                                                                                | Written as                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `fontFamily`      | a family in `timeline.fonts`                                                                         | `font-family: "Oswald", sans-serif`                                               |
| `fontSize`        | composition pixels, 1 to 2000                                                                        | `font-size: 140px`                                                                |
| `fontWeight`      | 100 to 900 in hundreds                                                                               | `font-weight: 700`                                                                |
| `italic`          | `true`, or `false` for upright letters                                                               | `font-style: italic`                                                              |
| `letterSpacing`   | em, -1 to 2: 0.08 is 8% of the font size                                                             | `letter-spacing: 0.08em`                                                          |
| `lineHeight`      | multiple of the font size, 0.5 to 5                                                                  | `line-height: 1.1`                                                                |
| `color`           | `#rrggbb` or `#rrggbbaa`                                                                             | `color: #ffcc00`                                                                  |
| `textAlign`       | `left`, `center`, `right`, `justify`                                                                 | `text-align`                                                                      |
| `textTransform`   | `none`, `uppercase`, `lowercase`, `capitalize`                                                       | `text-transform`                                                                  |
| `stroke`          | `{color, width}`: a line outside the letters, 0 to 500 pixels wide                                   | `-webkit-text-stroke: 6px #000000; paint-order: stroke fill` for a width of 3     |
| `fill`            | a colour, `{from, to, angle}` for two colours, a [gradient](#gradients), or an [image](#image-fills) | `background: #000000b3` or `background: linear-gradient(90deg, #ff0000, #0000ff)` |
| `border`          | `{color, width}`: a line just inside the box's edge, 0 to 500 pixels wide                            | `border-color: transparent; outline: 4px solid #ffffff; outline-offset: -4px`     |
| `borderRadius`    | pixels, or four: `[top left, top right, bottom right, bottom left]`                                  | `border-radius: 24px` or `border-radius: 24px 24px 0px 0px`                       |
| `shadow`          | `{x, y, blur, color}`, pixels and a colour                                                           | `filter: drop-shadow(0px 4px 12px #000000b3)`                                     |
| `blur`            | pixels                                                                                               | `filter: blur(2px)`, after any shadow                                             |
| `width`, `height` | composition pixels                                                                                   | `width: 480px`                                                                    |
| `objectFit`       | `contain`, `cover`, `fill`, `none`, `scale-down`                                                     | `object-fit: cover`                                                               |
| `blend`           | a [blend mode](#blend-modes)                                                                         | `mix-blend-mode: screen`                                                          |
| `mask`            | `{shape, box, feather}`, a [mask](#masks)                                                            | `mask:` and its gradients                                                         |

`stroke` and `border` are set whole. A width of 0 hides a line the composition's styles draw, while `null` brings it back. Neither moves anything around it.

Text fields, `stroke` included, need a text element and `objectFit` a video or image; other clips and audio are refused with `unsupported`, as is an undeclared font. A title takes only `blend`; the rest of its look is `setClip.title`. Each field is written into the clip's own `style` attribute, leaving every other declaration, stylesheet and script alone. Inline style beats the composition's stylesheets but not its animation of the same property, so check with `timeline_view`. `timeline_read` returns `style` with the fields set inline in this form; a value written another way, such as `color: var(--accent)`, is left out and kept until you set that field. Shadow and blur share `filter`, and a dip transition hides them while it runs, except on a cropped clip with a shadow. There the crop is written in `filter` too, as `url(...#crop)` ahead of the shadow, because a `clip-path` would cut the shadow off; set it with `setClip.crop`.

#### Gradients

`fill` with a `type` is a gradient of 2 to 12 colours. Each of its `stops` has a `color` and a `position` in percent:

```json
{
  "type": "setClip",
  "clipId": "badge",
  "style": {
    "fill": {
      "type": "radial",
      "x": 30,
      "stops": [
        { "color": "#ffd166", "position": 0 },
        { "color": "#ef476f", "position": 60 },
        { "color": "#26324a", "position": 100 }
      ]
    }
  }
}
```

| Type     | Its own fields                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linear` | `angle`: 90 runs left to right, 180, the default, top to bottom                                                                                                                  |
| `radial` | `shape`: `ellipse` (the default) or `circle`; `size`, what the last colour reaches: `farthest-corner` (the default), `farthest-side`, `closest-corner`, `closest-side`; `x`, `y` |
| `conic`  | `angle` where the first colour starts, clockwise from the top, 0 by default; `x`, `y`                                                                                            |

`x` and `y` place the centre in percent of the box, 50 by default. `repeat: true` starts over past the last colour, for stripes and rings. `fill` is set whole, and stops come back sorted by position. A linear gradient of two colours at 0 and 100 reads back as `{from, to, angle}`.

#### Image fills

`fill` with a `src` draws an image from the project:

```json
{
  "type": "setClip",
  "clipId": "badge",
  "style": { "fill": { "src": "assets/paper.jpg", "fit": "cover", "y": 0 } }
}
```

| Field    | Value                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src`    | the image's path from the composition's own folder: `assets/paper.jpg` in `index.html`, `../assets/paper.jpg` in `compositions/scene.html`. A file the project doesn't have is refused with `not_found` |
| `fit`    | `cover` (the default) fills the box and crops, `contain` shows all of it, `fill` stretches it, `none` keeps its own size                                                                                |
| `x`, `y` | percent, 50 by default: 0 lines up the left or top edges, 100 the right or bottom                                                                                                                       |
| `repeat` | `true` tiles it across the box, for textures                                                                                                                                                            |

`fill` is set whole. `media_rename` and `media_relink` keep it pointing at its file.

#### Blend modes

`blend` sets how a clip mixes with the picture on the tracks beneath it. `null` is Normal. Any visual clip takes one, titles included; adjustment layers do not.

| Mode                                      | Use it for                                                             |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| `screen`, `add`, `lighten`, `color-dodge` | Light leaks, flares, sparks and smoke shot on black, which drops out   |
| `multiply`, `darken`, `color-burn`        | Ink, paper and drawings on white, which drops out, and darkening       |
| `overlay`, `soft-light`, `hard-light`     | Texture, grain and contrast: middle grey leaves the picture as it is   |
| `difference`                              | Lining up two copies of a shot, which cancel to black where they match |

```json
{ "type": "setClip", "clipId": "leak", "style": { "blend": "screen" } }
```

Lower the clip's `opacity` to weaken the effect.

#### Masks

`mask` shows only a rectangle or ellipse of the clip. Set all three fields together. Use `null` to show the whole clip again. Titles do not take masks.

- Set `shape` to `rectangle` or `ellipse` to fill the box.
- Set `box` to `{x, y, width, height}` in fractions of the clip's size, measured from the top left before scaling and positioning. Keep the box inside the clip.
- Set `feather` to the distance in pixels the edge fades inward. Use 0 for a hard edge.

For a circle, make the box square in pixels. This example places a round camera at the bottom right of a 1920 × 1080 video.

```json
{
  "type": "setClip",
  "clipId": "camera",
  "scale": 0.4,
  "x": 640,
  "y": 324,
  "style": {
    "mask": {
      "shape": "ellipse",
      "box": { "x": 0.275, "y": 0.1, "width": 0.45, "height": 0.8 },
      "feather": 54
    }
  }
}
```

Paint order is track order: a clip on a higher track draws over a lower one. Move a clip to another track to bring it forward or send it back.

### Colour grade

`setClip.grade` grades a video, image or adjustment layer. Fields left out keep their values, `0` resets a basic control, and `null` resets a curve or removes an editable LUT. `grade: null` resets the grade. On a clip with `gradeExtras`, it keeps the additional settings and any LUT:

```json
{
  "type": "setClip",
  "clipId": "interview",
  "grade": {
    "adjust": { "temperature": 0.25, "contrast": 0.15, "saturation": 0.1 },
    "wheels": {
      "shadows": { "hue": 190, "amount": 0.3 },
      "highlights": { "hue": 30, "amount": 0.25 }
    },
    "curves": {
      "master": [
        [0, 0.02],
        [0.25, 0.22],
        [0.75, 0.8],
        [1, 1]
      ]
    },
    "lut": { "src": "luts/film-look.cube", "intensity": 0.6 }
  }
}
```

| Field         | Value                                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preset`      | A built-in look the schema lists, such as `warm-daylight`: sets every `adjust` field to its values, then `adjust` applies on top                    |
| `adjust`      | `exposure` in stops, -2 to 2; `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `temperature`, `tint`, `vibrance`, `saturation` from -1 to 1 |
| `wheels`      | `shadows`, `midtones`, `highlights`: `hue` in degrees, `amount` 0 to 1, `level` -1 to 1. Teal shadows and orange highlights are hues 190 and 30     |
| `curves`      | `master`, `red`, `green`, `blue`: 2 to 16 points `[input, output]` from 0 to 1, through a smooth monotone curve                                     |
| `hueCurves`   | `hueVsHue` (degrees, ±180), `hueVsSaturation`, `hueVsLuma` (±1): 3 to 16 points `[hue, change]` around the wheel                                    |
| `secondaries` | Up to four `{key: {hue, saturation, luma}, correction: {hueShift, saturation, luma, temperature, tint}}`, each changing only what its key selects   |
| `lut`         | `{src, intensity}`: a project `.cube` applied after the other colour corrections                                                                    |
| `intensity`   | The colour correction mixed with the ungraded picture, 0 to 1                                                                                       |
| `details`     | `vignette` (off at 0), `vignetteMidpoint` (0.5), `vignetteFeather` (0.65): 0 to 1. `vignetteRoundness`: −1 to 1, default 0                          |

The stages run in that order on display-referred BT.709 RGB ([details](architecture.md#colour-grading)). To make a clip warmer, read its `grade` and raise `adjust.temperature`, then check with `timeline_view` and its `levels`. `grade` includes the basic values inherited from a preset. Effects and other source settings stay with the clip. If `gradeExtras` is `lut`, leave the LUT in the source and edit the other controls as usual. `sourceRestrictions.grade` explains when a grade cannot be changed, for example when a variable sets the exposure. Razor cuts and copies keep the grade.

For a soft vignette over the whole edit, use `{"type":"setLook","grade":{"details":{"vignette":0.4,"vignetteFeather":0.8}}}`. Set `vignette` to 0 to turn it off and keep the shape.

Some grades make an MP4 export much slower, such as grain or a vignette on a zoomed clip, because the browser then has to draw those frames. When an edit adds five seconds or more of them, the reply's `notices` gives the number of frames and the reason.

`lut_import` copies a `.cube` 3D LUT from a full path on this computer into `luts/` and returns its path for `grade.lut.src`. It takes up to 65 points per axis and 16 MB, every value a finite number within ±4. `luts_list` lists the LUTs in `luts/`. `grade_save_lut` bakes a clip's grade into a new LUT there, at `size` 33 or 65, to reuse the look on other clips. It refuses spatial effects such as a vignette or scanlines, and source-only LUTs. History records the new file as the caller's import, so undo leaves it in `luts/`, as it leaves imported media.

`grade_match` takes `projectId`, `src` as in `clip.src`, a project-relative still path in `reference`, and optionally `composition` (default `index.html`). It compares the ungraded middle frame of the first clip of that source with the still and replaces the source grade in one undo step. Clip overrides stay in place. The reply gives the new `revision`, `path` of the 33-point LUT (`luts/match-camera.cube` for `camera.mkv`, numbered if taken), and Lab `anchors`. Each of `skin` and `rest` gives `before` (source) and `after` (target): `L` at the 5th, 50th and 95th percentiles and mean `a` and `b`. If either group covers less than 2% of either picture, `whole` replaces both.

To grade the whole timeline, titles included, set its look: `{ "type": "setLook", "grade": { "adjust": { "temperature": 0.2 } } }`. `setLook.grade` changes `timeline.look` as `setClip.grade` changes a clip, and `null` removes it. The look runs after every clip and track and always covers every frame, whatever you cut. It is not listed as a clip or track. To turn an adjustment layer into the look, send `setLook` with its grade, `remove` the layer and `removeTrack` its emptied track in one call, as the layer menu's **Make this the look** does. A DaVinci Resolve export leaves the look out and says so in its notes.

To replace several grades in one undo step, use `{"type":"pasteGrade","clipIds":["wide","close"],"grade":{"adjust":{"exposure":0.5}}}`. Pass a clip's `grade` from `timeline_read` to copy it, or `null` to reset the selection. Unlike `setClip`, this replaces the whole editable grade. Each clip keeps its additional source settings and their LUT.

To grade several clips together, or part of the timeline, insert a clip with `kind: "adjustment"` and no `region`, and set its grade with `setClip.grade`. Each lower clip's own grade runs first.

To grade every clip of one file, use `{ "type": "setSourceGrade", "src": "media/camera.mkv", "grade": { ... } }`, with `src` as `clip.src` has it. It edits `timeline.sourceGrades[src]` as `setClip.grade` edits a clip's grade, and `null` removes it. Every video and image clip of the file follows it, including pieces split, pasted or inserted later, and reads it as its `grade` with `gradeFrom: "source"`. A clip with its own grade keeps it; `setClip.grade` on a following clip starts its own grade from the source grade, and `setClip.grade: null` returns it to the source grade. Replies that change one carry `changes.sourceGrades`. A clip in a hand-written colour group has `sourceRestrictions.grade` and does not join.

### Remove background

A video clip's `background` is null while it keeps its background. Once removed, it reads like `{"mode": "remove", "state": "running", "progress": 0.42, "shrink": 1, "soften": 1}`. `state` is `ready` (the cutout shows in preview and export), `waiting`, `running` with `progress` from 0 to 1, `needs-model`, or `failed` with `error`, which also covers a clip with no person or subject in it.

```json
{ "type": "setClip", "clipId": "interview", "background": { "mode": "remove" } }
{ "type": "setClip", "clipId": "interview", "background": { "shrink": 2, "soften": 3 } }
{ "type": "setClip", "clipId": "interview", "background": null }
```

The edit is one undo step, and the matte job runs after it. Setting `{"mode": "remove"}` again on a failed clip retries it. Shrink and soften take whole source pixels, 0 to 8. Audio, titles, scenes, images and adjustment layers have no background.

To put words behind the subject, place the video on V1, a title on V2 and the same stretch of video on V3. Remove the background on V3 only. At the timeline's size and rate, `export_start` can composite the cutout over the title in MP4 without whole-frame capture.

`matte_status` reports the model (`ready`, `missing` with `bytes`, `downloading`, `failed`, or `no-runtime` when the ONNX runtime is not installed, with the command that installs it in `error`), every matte job in the project with its progress, and each video clip's `background`. Poll it when you need the cutout before rendering; an export waits for missing mattes by itself. `timeline_view` and `export_frame` show the cutout once the clip is `ready`. Before that, `timeline_view` shows the original picture and adds a line such as `Background still shown on V3: assets/talk.mp4 is not cut out in this frame.`, and `export_frame` refuses the frame. `matte_cancel` stops a queued or running job and keeps completed frames. An export that needs the stopped cutout fails and names the clip’s source. The clip stays in `mode: "remove"`. Set its background to `null` to keep it, then turn Remove on again to resume from the saved frames. `matte_download` fetches the 168 MB model, once, and always asks first.

### Transitions

A transition sits on a cut between two video, image, audio or `composition` clips on one track; captions take none. Set it with `setTransition`, naming the clip that ends at the cut and the one that starts there:

```json
{
  "type": "setTransition",
  "from": "talk-1",
  "to": "talk-2",
  "transition": { "kind": "dissolve", "duration": 30, "alignment": "center" }
}
```

`kind` is `dissolve` (the default) or `dip`, to black and back. `duration` is in frames. `alignment` is `center` (the default), `start`, which begins on the cut, or `end`, which finishes on it. `transition: null` removes it. Linked partners that meet at the same frame get the same transition, so a shot's sound crossfades with its picture; `linked: false` sets only the named cut. Each side of an audio crossfade uses an equal-power curve by default. A clip with its own automation keeps it and uses a linear fade instead.

`setTransitions` sets several cuts in one command: `cuts` is a list of `{from, to, transition}` with a complete `transition`. List picture and sound cuts separately to set both. An optional `fades` list of `{clipId, fadeIn, fadeOut}` in frames adds fades on clip edges without a transition, after the cuts. If one fails, nothing changes.

`timeline_add_transitions` adds default transitions, as Ctrl+T and Shift+T do in the editor. Pass `clipIds`, `expectedRevision` and a `scope` of `both`, `video` or `audio`; `both` includes linked partners. Each cut between two of those clips on an unlocked track gets one second on picture, centred or on the side that has media to play, and a 2-frame crossfade on sound, except where the sound runs straight on in the same file. A selected sound clip whose start or end touches nothing fades in or out over 3 frames. Pass `fades: {in, cross, out}` in frames to change the sound lengths, or 0 to skip one. A cut where either clip already has a transition, or a fade on its edge at the cut, keeps it and gets no new transition on that track, including a video with its own fade. A separate linked picture track can still get its dissolve. The reply's `measured` counts `added`, `kept` (cuts that already had a transition or fade, not every cut left unchanged), `skipped` (no room), `shortened`, `fadesIn` and `fadesOut`. It is one undo step, named Batch fades for scope `audio`.

Reads keep both clips' start and length at the cut and give the transition as `transitionOut` on the first and `transitionIn` on the second. A transition plays media past each clip's edit point, half each way for `center`. A length that does not fit is refused with `out_of_bounds` and the longest that does, such as "Only 13 frames fit at this cut: talk.mp4 has 6 frames of media before its in point." Stills and compositions that declare no length have no limit. A nested timeline's own sound crossfades with its picture.

A transition owns the fades on its edges, so `setClip.fadeIn` or `fadeOut` there is refused. It stays through a roll, a razor elsewhere in either clip, and moves and ripples that keep the clips together; a trim that leaves less room shortens it. Moving either clip away, opening a gap or deleting either clip removes it.

### Sync by sound

`timeline_sync` lines up recordings of one take, such as a camera and a screen recording, by their sound, as one undo step named "Sync by sound". Pass `clipIds` naming clips of two or more files, their linked partners come too, and `expectedRevision` from `timeline_read`. `cameraId` names a clip of the file that stays put; without it, the file whose role is `camera`, else the one on the upper picture track. Each file must be uncut and at normal speed.

The offset comes from the files' sound levels, matched over their whole overlap at 10 ms and refined at 2 ms. Every other file slides so the same moment plays together: whole frames by moving, the rest in its source in. When the camera's picture sits below the screen's and both picture tracks hold nothing else, the two trade tracks, so the camera is on the upper one. Every file is then linked into one group, cut where a file starts or ends so each piece holds every file or one. `setSource` records each file's take and, where it has none and the file has a picture, its role: `camera` for the camera, `screen` for the rest. A file's pieces start on the Camera [scene](#scenes) when it first becomes the camera or the screen. `timeline_read` returns them as `timeline.sources`, by `src`; `setSource {src, take, role, head}` changes one, and `null` clears a field.

The reply's `measured.synced` lists each other file's `offset` in seconds after the camera's start (negative is before), the same in `frames`, `confidence`, how many times the match beats any other, and `drift`, how far the last 60 seconds of the overlap land from the offset, in seconds. `measured.camera` is the camera's file. `measured.notice` says it in a line, such as "Synced. screen.mkv starts 3.40 s after camera.mkv." Every file keeps playing its own sound: after syncing a separate recording, mute the camera's with `setClip`, `audioMuted: true` on a video or `enabled: false` on its audio clip. The camera's transcript and captions keep their words while the linked recording plays, whichever scene is on. When no match beats every other by 1.5 times, the sync is refused with "Could not match the sound of camera.mkv and screen.mkv." In a synced take each file's clips measure their `syncOffset` against the camera's picture or sound in their link group, so an angle moved or slipped alone reads out of sync.

### Scenes

A synced camera and screen switch between five scenes. `setScene {from, to, scene}` sets one from frame `from` to frame `to` (exclusive). To match **Inspector > Scene** on a selection with gaps, send one command per selected run in a single `timeline_edit` batch. The whole batch is one undo step. When a change lands within three frames of a cut without being on it, the old or new layout flashes there: the reply's `warnings` names the clip and the frame to set instead.

```json
{ "type": "setScene", "from": 1800, "to": 2400, "scene": "side" }
```

| Scene    | Camera                                                  | Screen                                  |
| -------- | ------------------------------------------------------- | --------------------------------------- |
| `camera` | full frame                                              | hidden                                  |
| `screen` | hidden                                                  | full frame                              |
| `side`   | right third, full height                                | left two thirds, whole capture, centred |
| `inset`  | 480 by 360 box, 40 px from the right and bottom, on top | full frame                              |
| `half`   | right half, full height                                 | hidden                                  |

In a portrait project, three scenes fit the upright frame. Use `side` to put the screen above the speaker.

| Scene   | Camera                                                         | Screen                                           |
| ------- | -------------------------------------------------------------- | ------------------------------------------------ |
| `side`  | bottom half, full width                                        | whole capture, full width, resting on the camera |
| `inset` | 480 by 360 box of a 1080 by 1920 frame, right, over the screen | full frame                                       |
| `half`  | bottom half, full width                                        | hidden                                           |

Clips placed with these layouts carry `data-cutroom-portrait` and read back as `portraitLayout: true`. Older portrait clips keep their framing through unrelated edits and partial scene changes. To update one, apply the scene over the entire clip. Switching between landscape and portrait also updates the layouts.

The space `side` leaves above a wide screen is free for captions and titles. Captions start lower, over the face, so an edit that sets the scene says when lines cross it. `captions_edit` with layout `bottom` 82 moves them to that space.

On unlocked tracks, every video clip between `from` and `to` whose file has a `role` gets the scene. A clip the range covers whole saves it as `data-cutroom-scene`. Its position, scale, crop and enabled follow from the scene, the file's role and picture size, and the frame, so stock HyperFrames plays the same film; a hidden angle is disabled. In Side by side, a crop changed in the source on the camera stays through edits to other clips while the camera's position and scale and its screen are still placed as Side places them, until an edit changes that camera or its layout, such as setting its scene again. Any other placement written outside the scene is replaced by the scene's on the next edit. A clip whose layout changes inside it is not cut: it keeps its sound, effects, links and transitions, and saves its changes as `data-cutroom-scene-steps` with matching Hold keyframes on position, scale and crop, where a hidden angle is cropped away so its own sound keeps playing. An angle an earlier scene hid along with its own sound keeps that sound off with `audioMuted` when a new layout shows it. `timeline_read` returns those changes as `clip.sceneSteps`, in clip-local frames, instead of `clip.scene`. A constant speed change moves each change to the first frame that shows its moment in the source. A change shorter than the frames a sped-up clip skips is dropped, and one that starts on a skipped frame starts on the next frame shown. Changing the speed back cannot recover what was skipped, so a change can come back up to one frame per skipped frame longer or not at all; Undo restores it exactly. A speed ramp keeps changes on their clip frames. If another writer changes those keyframes, the clip reads back as the keyframed motion it shows, without `sceneSteps`. The screen always shows its whole capture. Camera fills the frame without extra zoom unless the source has a head box. With a head box or a smaller camera layout, the camera centres on the head and moves in toward one source pixel per frame pixel while the head box with 10% to spare still fits. In the bottom half of a portrait frame, the camera centres on the head and fills the width. Where only one angle plays, it fills the frame, also after a trim or move leaves the other angle covering only part of a clip. To update an existing Inset with a late screen start, apply Inset again. `timeline_read` returns `clip.scene`, omitted on a clip placed by hand.

`setSource {src, head: {x, y, width, height}}` sets where the camera's head and headphones sit, as fractions of its picture. A saved Camera close-up that used the old automatic framing has `clip.cameraCloseUp: true`. Other clips from the same file keep their own framing. Pass `head: null` to reset Camera to the wide shot. The smaller layouts use 0.33, 0.10, 0.34, 0.65 when no box is set. A role needs a file with a picture. A file's pieces start on the Camera scene when it first gets a role, except pieces a scene cannot place, and are released when its role is cleared. Changing a role, the head box or the project size places every scene clip again. When a role change leaves a take's camera on the lower of two picture tracks that hold only its camera and screen, the two tracks trade pieces.

`scene: null` releases the clips and leaves their position, scale, crop and enabled as they are. Once no stretch of a clip has a scene, including after its file's role is cleared, the clip is placed by hand: a clip whose layout changed inside it keeps that picture as Hold keyframes on position, scale and crop, and a hidden angle with its own sound stays cropped away. To set a scene on such a clip again, remove those keyframes from it and its partner with `removeKeyframe`, or undo the release. Refused: a range with no synced camera or screen clip ("No synced camera or screen clip between A and B"), a clip with position, scale or crop keyframes ("X has keyframed motion. Remove it or leave its scene at None."), a clip with its own width, height or a fit other than contain ("X has its own box or fit. Reset its box and set its fit to Contain, or leave its scene at None."), Inset while the camera's track is below the screen's ("Inset needs the camera above the screen."), a change inside a clip whose files have no measured picture size ("Measure the camera and screen before changing their layout."), and more than 1,000 changes inside one clip ("X would change layout N times; a clip holds at most 1,000 changes."). `setClip` on the position, scale, crop, enabled, keyframes other than opacity, width, height or fit of a clip with a scene is refused with "X is placed by its scene. Set the scene to None to place it by hand."

### Keyframes

Position, Scale, Rotation, Crop and Opacity can be keyframed on a visual clip. `timeline_read` returns them in `clip.keyframes`: per property, a list of `{ frame, value, ease }` in clip-local frames, in the same units as the static fields. A keyframed property's static fields read `null`, and `keyframes` is `null` on a clip without any:

```json
"keyframes": {
  "opacity": [
    { "frame": 0, "value": 0, "ease": "linear" },
    { "frame": 15, "value": 1, "ease": "linear" }
  ],
  "position": [
    { "frame": 0, "value": { "x": -200, "y": 0 }, "ease": "ease-out" },
    { "frame": 20, "value": { "x": 0, "y": 0 }, "ease": "linear" }
  ]
}
```

A property holds its first value before its first keyframe and its last value after its last. `ease` shapes the motion to the next keyframe: `linear`, `ease-in`, `ease-out`, `ease-in-out`, or `hold`, which keeps the value until the next one. For any other curve, give the four numbers of a CSS `cubic-bezier`: `[0.2, 0, 0, 1]` starts fast and lands softly, and `[0.34, 1.56, 0.64, 1]` passes the next value and settles back. The first and third numbers run from 0 to 1, the second and fourth from -1 to 2. `position` and `scale` values are `{ x, y }`, `crop` is `{ top, right, bottom, left }`, and `rotation` and `opacity` are numbers.

Use the singular commands for one keyframe and the plural commands for 2 to 1,000 distinct frames on the same property. Send several properties together in one `timeline_edit` for one undo step.

```json
{ "type": "setKeyframe", "clipId": "logo", "property": "scale", "frame": 0, "value": { "x": 0.8, "y": 0.8 }, "ease": "ease-out" }
{ "type": "removeKeyframe", "clipId": "logo", "property": "scale", "frame": 0 }
{ "type": "moveKeyframe", "clipId": "logo", "property": "scale", "frame": 0, "to": 12 }
{ "type": "setKeyframes", "clipId": "logo", "property": "scale", "points": [{ "frame": 0, "value": { "x": 0.8, "y": 0.8 }, "ease": "ease-out" }, { "frame": 12, "value": { "x": 1, "y": 1 } }] }
{ "type": "removeKeyframes", "clipId": "logo", "property": "scale", "frames": [0, 12] }
{ "type": "moveKeyframes", "clipId": "logo", "property": "scale", "frames": [0, 12, 24], "by": 12 }
```

`setKeyframe` adds a keyframe or changes the one at that frame. What it leaves out of `value` keeps what the clip shows there, so `{ "property": "position", "frame": 30, "value": { "x": 80 } }` moves only X. The first keyframe replaces the static value, and `setClip` refuses a keyframed property. Removing the last keyframe leaves its value as the static value. `moveKeyframe` keeps the value and ease. Use `moveKeyframes` to shift several keys of one property together. A positive `by` moves them later, a negative one earlier. A key can land on a frame another selected key leaves. New keyframes must lie inside the clip, one per frame per property. `setClip.keyframes` replaces all of a clip's tracks at once, and `null` clears them. Keyframing Scale or Rotation on a clip with a static Position keyframes Position too, at the same frame.

`setKeyframes` applies points in the order listed. Each point sees earlier changes, so you can give only the axes you want to change or only `ease`. Existing keys keep their easing when you omit it. New keys default to linear. `removeKeyframes` requires every listed key to exist. If you clear a property, the last frame listed supplies the static value. Keys outside a trim still count toward the property's 1,000-key limit and stay in place unless you edit them.

`recordMove` moves a clip along a path, as recording a drag on the picture does:

```json
{
  "type": "recordMove",
  "clipId": "logo",
  "points": [
    { "frame": 0, "x": 0, "y": 0 },
    { "frame": 10, "x": 90, "y": -40 },
    { "frame": 20, "x": 200, "y": 0 }
  ]
}
```

`points` holds 2 to 100,000 Position offsets in frame order, at clip-local frames inside the clip. It saves only the Position keyframes needed to stay within `tolerance` of every point, 2 composition pixels unless you set it, and moves straight between them. `tolerance: 0` keeps every bend. The keyframes replace the clip's Position keyframes from the first point's frame to the last's. A property holds at most 1,000 keyframes, so a longer path is thinned further.

To edit a selection in one undo step, send one grouped command per property in the same batch. Use `moveKeyframes` to shift the selection, `setKeyframes` to paste or change easing, and `removeKeyframes` to delete. A move can land on another selected key but cannot replace a key outside the selection.

Keyframes stay on the content they animate: moves and ripples carry them, a head trim shifts them so each stays on its frame of footage, and a razor gives both pieces the keyframes. A clip whose own stylesheet animates it keeps that animation instead.

### Zoom, blur and highlight

`timeline_read` returns a clip's `region`, or `null`. On an ordinary clip it is a zoom of that clip. On an adjustment layer, a clip with `adjustment: true` that draws nothing itself, it is a zoom, blur or highlight of every picture on the video tracks below it:

```json
"region": {
  "effect": "zoom",
  "box": { "x": 0.55, "y": 0.1, "width": 0.3, "height": 0.3 },
  "in": 15,
  "out": 15,
  "ease": "ease-in-out",
  "blur": 0, "dim": 0.6, "area": "inside", "radius": 0, "feather": 0
}
```

`box` is in fractions of the frame from its top left: divide pixel positions in a `timeline_view` image by its width and height. A zoom keeps the frame's shape, centring your box in the smallest such box that holds it, up to 10x, so leave a margin. `in` is the frames from the clip's start over which the effect eases in, and `out` the frames before its end over which it eases out; 0 means none. `ease` is `linear`, `ease`, `ease-in`, `ease-out`, `ease-in-out`, `expo-in` (slow start, sharp finish) or `expo-out` (sharp start, slow finish). Blur uses `blur` (pixels) and `area` (`inside` or `outside` the box); highlight dims outside the box by `dim` (0 to 1) and blurs it by `blur`. Both use `radius` and `feather` (pixels) for the box's corners and edge.

An adjustment layer is an insert:

```json
{
  "type": "insert",
  "track": 2,
  "at": 120,
  "clip": {
    "kind": "adjustment",
    "duration": 90,
    "region": {
      "effect": "zoom",
      "box": { "x": 0.6, "y": 0.1, "width": 0.25, "height": 0.1 }
    }
  }
}
```

Fields left out of `region` take the effect's defaults: a 0.5 s `ease-in-out` ramp at each end for a zoom, full strength throughout for blur and highlight. `setClip.region` adds a zoom to one clip or changes only the fields it names; `null` removes it:

```json
{ "type": "setClip", "clipId": "recording", "region": { "effect": "zoom", "box": { "x": 0.2, "y": 0.3, "width": 0.4, "height": 0.4 }, "in": 20, "out": 0 } }
{ "type": "setClip", "clipId": "adjustment-2", "region": { "box": { "x": 0.25, "y": 0.1, "width": 0.3, "height": 0.3 } } }
```

Blur and highlight only work on an adjustment layer. An adjustment layer has no position, transform, style or keyframes. Ramps stay at the clip's edges through moves and trims, and a razor keeps the ramp in on the first piece and the ramp out on the second. Splitting a clip during its own zoom preserves the original motion on both sides, and later trims and rolls keep each piece on it. A speed change on a piece that ends at a cut retimes its part of the motion with it, and setting the speed back restores the motion. A ramp set on a cut edge starts from that edge. Where two zooms over one picture overlap, the later one takes over.

### Versions

For several takes on one thing, such as "give me 5 different animations for this line", put them on that clip as versions instead of placing five clips. The owner hovers to preview each and switches to the one to keep.

1. Write each version as its own scene with `source_write` and `expectedVersion: null`, such as `compositions/line-fan.html` and `compositions/line-wall.html`, each with its animation in clip-local seconds and the clip's length, as [Animated titles](#animated-titles) describes.
2. Call `clip_versions_set` once with the clip's id and every version as `{ "name": "Card fan", "src": "compositions/line-fan.html" }`, with `src` relative to the edited composition's folder. `active` picks the one shown first (default 0).

A scene clip keeps its id. A title or text clip becomes a scene clip in its place, and the reply's `clipId` names it. An image clip takes image files.

For footage, music or voiceover, give versions of the clip's own kind with an optional `sourceIn`, the In in source seconds, which defaults to the current In for the same file, the first picture for a different video or zero for new audio. For example, `{ "name": "Wide", "src": "cam-b.mp4", "sourceIn": 0.5 }`. The clip keeps its timing, speed, effects and look. Send versions for a linked picture and sound to the picture. Reads give each media version's `sourceIn` and `fits`; a version too short for the clip stays listed with a warning, and an offline one reads `offline: true`.

`clip_versions_list` returns the timeline `revision`, the `active` index and each version's `index`, `name` and `src`. Pass that revision as `expectedRevision` to `clip_versions_set`, `clip_version_show` or `clip_version_keep` to refuse a choice after another edit. If the revision changed, list the versions again and find the intended take by name.

`clip_version_show` switches by index or name. `clip_version_keep` keeps one take and removes the other choices from the clip. All files stay in the project. **Keeping by numeric index requires `expectedRevision`** because a reorder can put another take in that slot. You can also pass a name or omit `version` to keep the active take. Each edit is one undo step. `timeline_read` shows the list as `versions`, and `timeline_edit` takes `setVersions`, `setVersion` and `keepVersion`, plus `addVersion` (with no `version`, it copies the shown take of a footage or audio clip as `Take N`) and `renameVersion`.

Only the active version plays and exports. Names are 1 to 60 characters, distinct on the clip, and a clip holds 2 to 12 versions, each a file inside the project outside hidden folders. Edits keep the versions with the clip, and a razor leaves every version on both pieces.

### Animated titles

For motion the title presets do not cover, write the animation yourself as below.

Animation in the root script sits at times on the whole video. Cutroom moves those times with a clip where it can be sure of them, but not in scripts with conditions or callbacks, and pasted copies get new IDs those tweens do not target. Give each animated title its own scene file instead. HyperFrames places a scene's timeline at its host clip's start, so every edit carries the animation with it.

Keep the `<script src="assets/vendor/gsap.min.js"></script>` a new project's `index.html` carries, so preview, thumbnails and export work offline. Imported projects may have no local copy, and their titles stay static. To fix one, copy `node_modules/gsap/dist/gsap.min.js` from the Cutroom install to `assets/vendor/gsap.min.js` in the project, and add that script tag to `index.html` before any script that uses GSAP.

First call `source_write` with `path: "compositions/lower.html"`, `expectedVersion: null`, and the second HTML block below as `content`. Then place it with one `timeline_edit` insert, `{ "type": "insert", "track": 2, "at": 180, "clip": { "kind": "composition", "src": "compositions/lower.html", "duration": 180 } }`, which writes the first HTML block for you. Or `source_read` the root, add the host clip inside its `main` by hand, and save it with that read's version. Check the entrance with `timeline_view` at frames 180, 185 and 195 on a 30 fps project, then export the same range.

```html
<!-- index.html: the host clip -->
<div
  id="lower"
  class="clip"
  data-composition-id="lower"
  data-composition-src="compositions/lower.html"
  data-start="6"
  data-duration="6"
  data-track-index="2"
  data-width="1920"
  data-height="1080"
></div>
```

```html
<!-- compositions/lower.html -->
<template>
  <div
    id="root"
    data-composition-id="lower"
    data-width="1920"
    data-height="1080"
  >
    <p
      id="lower-text"
      style="position:absolute;left:120px;top:600px;margin:0;font-size:64px"
    >
      Ada Lovelace, Founder
    </p>
  </div>
  <script>
    {
      const clip = document
        .querySelector('[data-composition-id="lower"]')
        .closest("[data-start]");
      const inPoint = Number(clip.getAttribute("data-playback-start") ?? 0);
      const out = inPoint + Number(clip.getAttribute("data-duration"));
      const tl = gsap.timeline({ paused: true });
      tl.fromTo(
        "#lower-text",
        { opacity: 0, x: -60 },
        { opacity: 1, x: 0, duration: 0.5 },
        0,
      );
      tl.to("#lower-text", { opacity: 0, duration: 0.4 }, out - 0.4);
      window.__timelines ??= {};
      window.__timelines["lower"] = tl;
    }
  </script>
</template>
```

Tween positions are clip-local seconds. Anchoring the exit to `out` keeps the fade-out when the clip is shortened, and a razor through the title fades the first piece at the cut.

## Fonts

`fonts_list` returns `declared`, the families `index.html` declares, and `google`: Google Fonts families whose name contains `query`, most popular first, up to `limit` (30 by default), each with its category and weights.

`fonts_add` takes `family` as `fonts_list` spells it and `weights`. It downloads one TrueType file per weight into `assets/fonts` and declares each with `@font-face` in the `<style data-cutroom-fonts>` block of `index.html`, as one undo step; undo removes the files too. The family then appears in `timeline.fonts`, so `title.font` and `setClip.style.fontFamily` accept it. Preview and export load the local files and never fetch a font while rendering. Weights already added are skipped. A family `index.html` declares outside that block is refused with 409. Offline, both tools fail with `Couldn't reach Google Fonts. Check your connection and try again.` Import local font files from the inspector's Font menu.

Cutroom only contacts Google's font catalogue, CSS API and `fonts.gstatic.com`, sends nothing from the project, and accepts TrueType files up to 20 MB.

## Captions

Captions come from a transcript: transcribe a clip with `transcription_start`, import word timings with `transcript_import`, or import an SRT or WebVTT file with `subtitles_import`. Then one `captions_edit` call adds them:

```json
{
  "projectId": "…",
  "edit": { "action": "generate", "transcriptId": "…", "style": "karaoke" }
}
```

`edit.action` is one of:

| Action      | Fields                                        | Does                                                                                                                                                                                                                                                                                            |
| ----------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate`  | `transcriptId`, `style?`, `replaceHandEdits?` | Without captions, writes them and places one Captions clip on the Captions track if it has room, else on a new one with `autoSelect` off. With captions, rewrites them to follow the words where they now play. Captions edited by hand need `replaceHandEdits: true`.                          |
| `style`     | `transcriptId`, `style`                       | `karaoke` (each word lights up as it is spoken), `highlight` (a colour block behind the spoken word) or `plain`. Timing stays.                                                                                                                                                                  |
| `font`      | `transcriptId`, `font`                        | A family the project declares with `@font-face` (`fonts_list`; add one with `fonts_add`), or null for the default: Instrument Sans where the timeline declares it, otherwise Inter. Timing stays.                                                                                               |
| `word`      | `transcriptId`, `wordId`, text                | Changes how captions show one word. The transcript keeps its own text, and regenerating keeps the correction.                                                                                                                                                                                   |
| `words`     | `transcriptId`, `wordIds`, text               | Corrects several words at once, such as a name misheard throughout. For a name heard as two to four words, give a list of their ids, neighbours in the transcript and in order: `[["w1","w2"],"w9"]`. Give the text without punctuation: each place keeps its own. Cut words are corrected too. |
| `transform` | `transcriptId`, `wordIds`, `transform`        | Sets the selected words' X and Y offsets in composition pixels, uniform scale and rotation in degrees. Omitted fields stay as saved. Pass null to reset.                                                                                                                                        |
| `layout`    | `transcriptId`, optional settings below       | Split, join or hold lines and set position, size, colours and words per line. Omit fields to leave them alone.                                                                                                                                                                                  |

`captions_list` takes `transcriptId` for one transcript's captions, and `from` and `to` in composition seconds for the lines of a stretch. Without `from` or `to`, captions with more than 16 KB of lines, about seven minutes of speech, leave out `cues` and `layout.lines` and give `lineCount` and `linesLeftOut` instead. `captions_edit` answers the same way.

`layout.lines` holds arrays of transcript word IDs. To split `["w1","w2","w3"]` after the second word, send `["w1","w2"],["w3"]`. Send only the lines you change; the others stay. Keep every ID `captions_list` gives between the first and the last you send, in order. Cut words are not in the captions, so leave them out; when a cut is restored, its words come back and the breaks you chose stay. `bottom` is the percentage up from the bottom of the picture (0 to 95), `fontSize` is in picture pixels and `hold` is a boolean. Pass `null` for `lines`, `bottom` or `fontSize` to restore that automatic setting. With `hold: true` the final line keeps its normal end.

`textColor` and `highlightColor` take six-digit hex colours (`#rrggbb`). Highlight colours the spoken word in Karaoke and its background in Word highlight. Plain uses only the text colour. Pass `null` to restore white text or the default gold highlight.

`wordsPerLine` sets the maximum for automatic lines (1 to 12, or `null` for no word limit). Only the lines you split or join by changing `lines` keep their exact grouping when the limit changes.

```json
{
  "projectId": "…",
  "edit": {
    "action": "layout",
    "transcriptId": "…",
    "lines": [["w1", "w2"], ["w3"]],
    "bottom": 51.7,
    "fontSize": 72,
    "textColor": "#ffe0b3",
    "highlightColor": "#6bfde8",
    "wordsPerLine": 3,
    "hold": true
  }
}
```

Each call is one undo step and returns what `captions_list` does: the captions clip and file, the style, `layout`, `font` (null for the default), `fonts` (the families `font` can name), each line in composition seconds, `edits` (corrected words by id, empty for a word that shows as part of the one before it when both play), `stale`, and `handEdits`. `stale` is true when the captions no longer show the words where they play, or were made for another picture size; how lines break and how long they stay up does not count. `staleReason` then names the first word that is off and by how much. To show a line early in a file you edit yourself, lower its `data-start`, then add the same time to its `data-duration`, its `--l` and each word's `--a`, so the words keep their times. Cutroom reads the active inline `--a` in seconds or milliseconds, including values such as `--a: 115ms`. `handEdits` lists what `generate` would replace in a file changed by hand: `lines` (breaks and timing) and `styling` (the stylesheet and markup). `notices` says when lines run across the camera in an Inset scene, how short a line must be to clear it, and the `bottom` that lifts every line above it. A `setScene` to `inset` that puts the camera under caption lines says the same in its own `notices`.

The captions file is `compositions/captions.html` beside the composition (`captions-2.html` and so on when taken), a HyperFrames scene with one `<div class="caption-group clip">` per line. Its host clip carries `data-track-kind="captions"`, which HyperFrames reads as the caption track.

Lines break at sentence ends, at pauses of half a second, and at the end of each imported subtitle cue. Longer phrases split into the fewest even lines that fit the caption box, preferring a clause end: 42 characters on a 16:9 or wider frame, 24 on a square or vertical one, and in proportion to the frame's width in between, such as 32 at 4:3. A line stays up 0.6 s after its last word unless the next starts sooner; an imported cue keeps its own end. Lines sit at the bottom of the title-safe area, 10% in from each edge, and 28% up on a vertical frame.

Captions follow edits:

- Script cuts and restores (`transcript_edit`, or Cut in the Script panel) rewrite the transcript's captions in the same undo step. Corrections stay with their words. Media linked to the take cuts in sync with it, and so does footage whose picture runs alongside more than half of the take, such as an unlinked screen recording or second camera, with its sound.
- Importing a transcript again rewrites its captions to the new words and clears their corrections, transforms and line breaks. The reply's `captionHandEditsReplaced` lists any hand edits this replaced.
- Other edits that change where the words play, such as a ripple delete, move, trim or mute of the footage, rewrite the captions in the same undo step. A razor leaves them alone. On a locked Captions track, or one with sync lock off, they stay put and `captions_list` reports `stale: true`; call `generate` again, or choose **Update captions** in the Script panel.
- `setFormat` with a new size lays captions out for it in the same undo step, and scales the X and Y of moved words with the text. Captions on a locked track, or one with sync lock off, keep their lines. Line breaks set by hand stay. A captions file whose styling was changed by hand stays as it is: the reply's `notices` names it and `captions_list` reports `stale: true`.
- A layout saved with `captions_edit` or recognised exactly in an older file follows edits and survives `generate`. Font size scales with the picture's shorter side. Rules you change or add in the file's `<style>`, such as an outline or font weight, also stay while the lines follow edits, unless one styles a numbered line (`#captions-line-2` or `:nth-child`). `generate` with `replaceHandEdits` replaces them. Other hand edits stay protected: when a cut, restore or timeline edit moves their words, the file stays as it is, the reply's `notices` names it, and `captions_list` reports `stale: true`.
- `style`, `font`, `word`, `words` and `transform` keep hand edits, or refuse with 409 when the change would have to replace one. Correcting a name to fewer words than it was heard as lays the lines out again.
- Regenerating rewrites the file and keeps word corrections, the style, the font and the clip's look. A captions file Cutroom cannot read back is refused rather than overwritten.

If Cutroom can't read a word's inline `--a` delay, `project_lint` reports `caption_word_delay` with the file, word and word ID. `captions_list` with that transcript ID, `captions_edit` and `captions_export` report the same problem until you fix the delay. Other transcripts remain available.

`captions_export` returns `{ format, filename, text }` for `format` `srt` or `vtt`: one cue per line, in the composition's seconds, from every piece of a split captions clip and clipped to each piece's edges. A line a split divides stays one cue while its pieces meet, and becomes one cue per part once they are moved apart.

Import the entire recording in source seconds, including words left out of the edit. For a rough cut, use `transcripts_list` to read the word IDs and `transcript_edit` to cut or restore them. A partial import leaves those words out of Script until [local transcription](transcription.md) finds them. The import reply includes `wordCount`, `cutCount` and a `next` reminder.

`transcript_import` and `transcription_start` take `mediaPath`, the file as `media_list` names it, and `sourceFile`, the timeline whose clips play it (`index.html` by default). A file has one script per timeline, and a clip that plays it through a link plays its words. To replace an existing script with `transcript_import`, explicitly set `replace: true`. Replacing keeps the transcript's id and clears its captions' corrections and transforms, along with hand edits to the captions file. The reply's `replaced`, `captionCorrectionsCleared` and `captionHandEditsReplaced` say whether that happened.

If you used WhisperX to plan cuts, attach the full transcript to the source mic with your first `timeline_edit`. Include this field alongside `commands` and `expectedRevision`. A single `history_undo` reverses the edit and attachment. For later edits, omit `transcript`. The batch fails if the recording already has a script or does not play in the resulting timeline.

```json
{ "transcript": { "mediaPath": "assets/mic.wav", "file": "words.json" } }
```

Both `transcript_import` and the `transcript` field accept one of the following inputs alongside `mediaPath` and optional `language`.

- `file` names a project-relative JSON file up to 32 MB. It can contain a WhisperX result, a word list, or an object with a `words` list.
- `whisperX` accepts the result directly. Cutroom uses `word_segments` or, if empty or absent, `segments[].words`. Untimed words are skipped and counted.
- `words` accepts entries with `id, text, start, end` or `w, s, e`. Use original media seconds for all times.

`subtitles_import` takes the file as `transcript_import` does, with `format` and the file's `text`. Cue times are seconds into the media file. Each cue's words share its time in proportion to their length, so Script cuts and karaoke work word by word, roughly. Styling tags are dropped. A file is refused, with the line at fault, when a time is malformed or past 24 hours, a cue ends before it starts, an SRT cue has no number, a WebVTT file lacks its `WEBVTT` header, a cue holds over 2,000 characters, or the file is over 2 MB or 20,000 cues.

`transcript_edit` with `action: "cut"` or `"restore"` and `wordIds` cuts or restores words. It refuses to cut a clip the page's code animates, or to restore words where one was cut; use `timeline_edit` there. With `action: "tighten"` and `leave` (0.05 to 2 seconds) it shortens every pause longer than `leave` between neighbouring words to `leave` within a frame, as one ripple delete and one undo step, such as "Tighten 12 pauses to 0.25 s". With `wordIds` it tightens only the pauses between those words; without, the whole script. Words with a title or another recording between them have no pause, so that clip stays whole. A pause under a clip that can't be cut in two, such as a graphic the page animates, stays as it was. The reply gives `tightened`, `removedSeconds` and `left`, the number of pauses that stayed, instead of `removed`.

If the recording loops past its end, `transcript_edit` refuses edits that could change later repeats. Use a separate timeline clip for each repeat to edit those words. `transcripts_list` lists each source word once.

For a whole-script tighten only, pass `edges: ["opening", "ending"]` to include both ends, or list one. Omit `edges` unless the person wants those stretches trimmed: they can contain picture, such as a title.

`transcripts_list` reads transcripts in timeline seconds. Pass `transcriptId` for one and `from`/`to` for a stretch of the timeline. `detail: "words"` lists each word's id, text, source `start` and `end`, `cut`, and `timelineStart`/`timelineEnd` (null when cut). For cut words, `cutAt` is the clip edge Script seeks to. A range includes those words at that edge, or at zero when the whole take is off the timeline. `detail: "lines"` gives one line per subtitle cue, or per sentence and wherever the recording pauses for 0.8 seconds or more, such as `12.40-15.10 cue-5-1..cue-5-7 So [um] we keep going`: its timeline span (`cut` when every word is), its first and last word ids, and its words, cut ones in brackets. The default, `auto`, lists words up to about 400 and lines past that, so read a long take as lines first, then a stretch as words for the ids to cut. `repeats` lists words that play twice in a row in that stretch, such as "on the, on the", each with its time, its text and the `wordIds` of the first saying for `transcript_edit` to cut. Some are meant, such as "very, very". It names up to 50, with `repeatCount` for the total past that. Every transcript carries `wordCount`, `cutCount` and `duration`, and `unreadable` lists a composition whose timeline can't be read.

Pass both `revision` and `wordsVersion` from `transcripts_list` as `expectedRevision` and `expectedWordsVersion` to `transcript_edit`. The revision protects changes to the timeline, including new clips that the same cut would also remove. Use the returned `revision` for the next edit of that timeline. If a replacement script reused the word IDs, Cutroom refuses the edit. Read the new words and select the passage again. Timeline cuts and restores leave `wordsVersion` unchanged.

Pass the `revision` from `transcript_edit` to the next `timeline_edit` as `expectedRevision`. For a cut, use `removed` rather than the word times to see what was cut. Each range gives `start` and `end` in timeline seconds before the edit. Cutroom can shift an edge by up to 120 ms to find a quieter frame. A range with `also: true` marks another occurrence, such as a copy in a cold open.

## Variables

HyperFrames compositions declare variables in `data-composition-variables` on `<html>` (or a `<template>` file's composition root) and bind them with `data-var-text`, `data-var-src` and `var(--id)` in CSS. Cutroom reads and writes the same declaration and applies overrides as `hyperframes render --variables` does, so values preview and export as they render from the CLI.

Each tool takes `projectId` and `composition` (`index.html` when omitted).

- `variables_list` returns `declarations` (`id`, `type`, `label`, `default`, and `min`, `max`, `maxLength` or `options` where declared) and `preview`, the overrides the editor's viewer shows now.
- `variables_preview` replaces those overrides with `values`, an object by variable id, without writing the source or history; `{}` returns to the defaults. Every open viewer reloads with them. They last until the server stops, and `timeline_view` still renders the defaults.
- `variables_set_default` writes `value` as the declaration's `default`, as one undo step, and clears its preview override.
- `variables_declare` adds `variable` (`id`, `type`, `label`, `default`, and the type's options) as one undo step. With `bind: { clipId, to }` it also binds the clip: `"text"` makes the variable the clip's words, `"color"` its inline text colour, `"font"` its inline font, and `"image"` an image clip's source. Give the variable the value the element shows now as its default, so the picture does not change.
- `variables_bind` binds an existing declaration with the same `bind`. Bindings need a unique authored element id on an unlocked track, and words need one plain line. Edit existing word bindings, titles, multiline text and responsive images in Source.
- `variables_remove` takes out the declaration `id`, as one undo step. Words, inline styles, `<style>` rules and images that used it keep its default value. It is refused while a script in the composition reads the variable.
- `variables_instance_read` takes a timeline and the `clipId` of a scene placed on it, and returns the scene's declarations, the `values` saved on that clip, and a `version`.
- `variables_instance_set` sets one variable `id` to `value` on that clip, as one undo step; `null` inherits the scene's default again. Pass the read's `version` as `expectedVersion` to guard against a concurrent edit.

Values are checked against their declaration before anything previews, renders or is written: strings up to `maxLength` and never past 2,000 characters, numbers within `min` and `max`, colours as hex (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), booleans, and enum values from `options`. Undeclared ids are refused. An image value is the path of an image in the project, relative to the composition file (project-root-relative for scene overrides), with `#` and `?` percent-encoded. A font value is one family, such as `Inter`; use one `timeline_read` lists under `fonts`, or add it with `fonts_add`. A family with a word that starts with a digit is saved in quotes, because CSS needs them. Variable ids are letters, digits, `-` and `_`.

## Review queue

Each message from Cutroom's agent panel includes the project ID and a digest of unfinished notes. Reconcile the message with that queue before working: withdraw what it cancels, with a reason. For a replacement, add the new request with `review_add`, then withdraw the old note with `replacedBy`. Cutroom credits its own agent's actions to the running message; every other client, including the `/mcp` endpoint and the stdio bridge, is recorded as an outside agent.

Claim a note before working on it, then complete it with a short note or block it with a question. To claim a blocked note answered in chat, pass the answer; it is saved on the note. `review_complete` records the latest edit linked to this note that is still applied. If the note has no linked history, it records the latest project entry. Pass a `revision` to choose an entry yourself. A claim lasts for the current Cutroom run, or until the server stops for an outside client; unfinished claims then return to the queue. Once sent, a note cannot be edited with `annotation_update` or removed with `annotation_remove`; withdraw it instead.

An outside client may also accept, send back, answer, reorder, restore and release notes. `review_accept_all` clears agent edit marks in a `composition` or the whole project and returns `{ accepted }`. The edits are already applied. Clearing marks preserves the edits, Undo history and note statuses. Cutroom's own agent may release its claim but cannot accept, send back, answer, reorder or restore. `review_reorder` takes `noteId` and `beforeId`, another unfinished note or `null` for the end.

Each MCP session associates edits with its own claims. Only the session that holds a claim can block or complete that note, even if another session has the same display name. If you reconnect and need to continue a note from an earlier session, use `review_release` and `review_claim` on that note. When a session has several claimed notes, pass `noteId` to each tool that edits a timeline, scene or script, such as `source_write`, `timeline_edit` or `captions_edit`. With one claimed note it is automatic, and ambiguous edits are refused before writing, so accepting one note never accepts another note's clips.

## Export

`export_frame` takes `projectId`, a zero-based `frame` and optional `composition` (`index.html` by default). It saves a full-size PNG of the saved composition in `.cutroom/renders`, as Save Frame does in the editor, and returns its `path` and `filename`.

`export_start` takes `projectId` and optional `composition`, `range`, `format`, `scene`, `angles`, `includeOverlays`, `quality`, `size`, `fps`, `gpu`, `maxBitrate`, `loudness`, `stems`, `chapters`, `captions`, `gifLoop`, `gifTransparent`, `variables`, `copyMedia`, `filename` and `directory`, and returns a `jobId`.

To render several versions of one edit, pass `"angles": ["cut", "camera", "screen"]` instead of `scene`. Choose two or three distinct angles. With `filename: "Walk.mp4"` the three files are `Walk.mp4`, `Walk camera.mp4` and `Walk screen.mp4`. `includeOverlays: false` removes overlays from the separate recordings only. The angles render in order from one snapshot. Later edits do not change the remaining files.

Poll `export_status` with the one `jobId`. For multiple angles, `angles` lists each `angle`, `outputPath`, `status`, any `error` and the saved file's `checks` where applicable. `files` lists finished outputs. A failed angle does not stop the next one. A job that finishes with at least one saved angle is `complete`; check each angle for failures. If all fail the job is `failed`. `export_cancel` stops the remaining work and leaves finished files in place.

- Omit `composition` to render `index.html`. Name a scene, such as `compositions/intro.html`, to render it alone at its own length, size and rate, named after the project and the scene (`Launch intro.mp4`). Another root timeline exports as `index.html` does.
- Omit `range` to export In to Out when both are marked, otherwise the whole timeline. `"marks"` requires both marks, `"timeline"` exports everything, and `{ "start": 30, "end": 90 }` exports those frames, Out exclusive.
- On a timeline with [scenes](#scenes), pass `"scene": "camera"`, `"screen"`, `"side"` or `"inset"` to use that layout for all camera and screen pieces in the video, including locked tracks. Where only one angle plays, it fills the frame. For `camera` and `screen`, set `includeOverlays: false` to show only that recording without B-roll, titles or captions, with black where the angle is absent. The default keeps overlays. The edit and sound mix stay unchanged. The [scene override](editing.md#export) replaces manual position, scale, crop, box and fit settings in the export. Omit `scene` to keep the edit as cut or if an angle has rotation keyframes.
- `format` is `"mp4"` (H.264 and AAC, the default), `"mov"` (ProRes 4444 with alpha and AAC), `"webm"` (VP9 with alpha and Opus), `"gif"` (no sound, 30 fps at most), `"wav"` (sound only) or `"resolve"`. MOV and WebM are transparent wherever the composition draws nothing, and so is a GIF with `gifTransparent`, so `{ "format": "mov" }` exports a title for compositing over footage; hide any full-frame background clip first.
- `"wav"` saves the mix after Main as 48 kHz, 24-bit stereo. Clips from 24-bit recordings keep their quietest detail. Other sources, clips with a speed ramp and 24-bit clips longer than about two hours mix at 16 bits. `{ "format": "wav", "stems": true }` also saves `<name> dialogue.wav`, `<name> music.wav` and `<name> effects.wav` over the same range, before Main and `loudness`. If a bus combines different stems, `export_start` names the bus. Use `routeAudioGroup` to separate the roles or omit `stems` to export just the mix. `export_start` and `export_status` list absolute paths in `files`, mix first. Wait for `complete` before opening them.
- `quality` is `"draft"`, `"standard"` (the default) or `"high"`, for MP4 and WebM.
- `size` is `"project"` (the default), `"1080p"` or `"4k"`, in the composition's orientation. The page is drawn at that size, so a 4K export of a 1080p project has sharp text. A size that isn't the composition's shape is refused.
- `fps` is 24, 25, 30 or 60, or the composition's own rate when omitted. `range` is in project frames; `export_status` reports it in the export's frames.
- `maxBitrate` caps an MP4's picture at that many Mbps, as the dialog's Bitrate limit does. Other formats refuse it.
- Set `loudness` to -16 or -14 to normalize the exported range to that many LUFS. Cutroom adjusts gain across the whole range, then applies a true-peak limiter set to -1.5 dBTP. Main is not changed. Omitting `loudness` skips normalization regardless of the dialog setting. AAC exports can still lower peaks to prevent clipping. GIF and Resolve refuse it.
- `chapters: true` writes `<name>.chapters.txt` from named markers at three or more distinct times in the range. The first line is `0:00 Intro` unless a named marker starts the export. Chapter starts must be at least 10 seconds apart. For markers on the same frame, the file uses the last name and the export notes list the names left out.
- `captions: "srt"` writes `<name>.srt` from the captions track, clipped to the range. Both files use time relative to the start of the video. Request either or both with a video format. `export_start` and `export_status` then include `files`, an array of absolute paths with the video first. Wait for `complete` before opening them.
- `gpu` (default true) encodes an MP4 drawn straight from its sources with NVENC when it works on this machine; `false` uses libx264.
- `gifLoop` is the GIF loop count, 0 to 65535; 0 loops forever.
- `gifTransparent` (default false) leaves areas the composition doesn't draw transparent in a GIF. A GIF's pixels are either clear or solid, so fades and soft edges cut off at half opacity. Without it, the GIF is drawn over the composition's background, as MP4 is.
- `variables` overrides the exported composition's variables, under the [same checks](#variables) as `variables_preview`. The viewer's preview overrides apply only when passed here.
- `directory` is an absolute existing folder; without it, exports go to the project's `renders` folder. `filename` must end in the format's extension and contain no folders. The full file name, including the extension, must fit in 200 characters and 255 UTF-8 bytes. Omit it to let Cutroom shorten long titles and pick the next free name. Queued and running exports hold their filenames, including audio stems, chapters and captions. If you give a single export a name that is taken, Cutroom suggests the next free name before the job starts. Cancelling releases any unwritten names.

`{ "format": "resolve" }` writes a DaVinci Resolve package and exports only the whole timeline; pass `"range": "timeline"` when both In and Out are marked. The package is a folder named `filename` or `<project> Resolve` holding FCPXML 1.11 linked to the original media, `<name> markers.edl` when there are markers, transparent `Layers/V<n>.mov` renders for tracks of titles, scenes, captions and other HTML, a MOV for each adjustment grade, blur or highlight, and one `.cube` per distinct clip grade in `LUTs/Cutroom Grades/`. `Summary.txt` says how to import it, lists what DaVinci Resolve won't show as Cutroom does, and holds a Py3 command that installs the LUTs and imports the timeline with each clip graded. `copyMedia: true` copies the media into a `Media` folder and links the copies. Even with `copyMedia: false`, a delayed MOV or MP4 that would skip frames in Resolve gets a picture copy in `Media` without re-encoding. When the picture starts late or the recording has several audio tracks, a WAV in `Sound` carries the first readable track at its original timing. Media outside the project or offline is left out and named in the notes. Constant speeds stay editable. Speed ramps render to picture layers and stretched WAVs. `Summary.txt` lists the speed points. A linked original with a detected variable frame rate blocks export, but rendered layers and WAV copies do not. See [Export](editing.md#export). When complete, `export_status` gives the folder as `outputPath` and `result` with the `timeline`, `markers`, `summary`, `importScript` and `gradeScript` paths and `notes`; `markers` and `gradeScript` are null when there are no markers or grades.

Each project can have one active export, from the editor or MCP. Other projects get their own job IDs immediately. The renderer works through them in order, including Resolve packages and all camera angles. While a job waits, `export_status` returns `status: "rendering"` and `stage: "Queued"`. Use `export_cancel` with its job ID to remove it from the queue. If the timeline or its source files change while the job waits, the export fails. Check the edit before starting a new export.

When an MP4 export draws overlays separately, `export_status` includes the same counts as the editor in `notes`, for example `"Overlays: 1 rendered, 3 reused."`.

`export_status` takes `jobId`, or `projectId` alone for that project's latest export, and returns `status` (`complete`, `failed` or `cancelled` when done), `stage`, `progress` from 0 to 100, `estimate` (`{ milliseconds, stage }` or null), `outputPath`, `sizeBytes`, `error` with a next step, `format`, `size`, `fps`, `range`, and once an export drawn from its sources finishes, `encoder`, with `gpuFailure` when NVENC failed and libx264 took over. An export started with `loudness` returns `loudness`: `lufs` and `truePeak` (dBTP) measured from the file, the `gainDb` applied, and `limitedDb`, the most the limiter lowered a peak. Up to four videos and stills of any shape, placed with `x`, `y`, `scale` and `crop`, draw from their sources too, at any speed or with a ramp. When a span needs the whole frame captured, such as a dip or blur over footage or a picture rotated, faded or zoomed over another, `captureNotes` lists it with the reason. Finished jobs stay readable for five minutes after the last check. For WAV, MP4, MOV, WebM and GIF, a server restart keeps the job ID and deadline. If the server stopped while checking a video, Cutroom checks the same file again without rendering it. After that, `export_list` still has the file. Jobs started in the editor show here too, and agent jobs show in the editor's Export indicator.

For MP4, MOV and WebM, `status: "complete"` means the file is ready to open. Keep polling `export_status` by `jobId` while `checks.status` is `"checking"` to get the saved file's results:

- `"complete"` reports `codec`, `width`, `height`, `fps`, decoded `frames` and `expectedFrames` for the exported range. `videoStart`, `audio.streamStart` and `audio.start` are in seconds. `audio.start` is the first decoded timestamp after priming, not the first audible sound. `audio` is null without a sound track.
- `checks.flashes` lists possible single-frame flashes. Like `range`, these are zero-based frames at the job's rate, including the In offset. For example, file frame 20 in a range starting at 12 is frame 32. These are places to review, not confirmed errors.
- `"failed"` includes `checks.error`. The saved export stays complete.

`export_cancel` takes `jobId` and returns `cancelled` once the render has stopped and its partial file is removed. A file already published stays. A native Cutroom agent can start and cancel exports only for its own run's project.

`export_list` returns the project's finished renders, newest first, with each `path`, `format`, `sizeBytes` and `modifiedAt` (milliseconds), including exports saved to other folders. A DaVinci Resolve package is one entry with `format: "resolve"`. Agents can't delete renders.

For example, after `projects_list` and `timeline_read`:

```json
{ "name": "export_start", "arguments": { "projectId": "…" } }
```

With both marks set, this exports the marked range. Keep the returned `jobId` and poll until `status` is `complete`, `failed` or `cancelled`:

```json
{ "name": "export_status", "arguments": { "jobId": "…" } }
```

To export the whole timeline despite the marks:

```json
{
  "name": "export_start",
  "arguments": {
    "projectId": "…",
    "range": "timeline",
    "quality": "high",
    "filename": "Final.mp4"
  }
}
```

To stop a job:

```json
{ "name": "export_cancel", "arguments": { "jobId": "…" } }
```

## Authored GSAP motion

`motion_read` takes `projectId`, `clipId` and an HTML `composition` (`index.html` by default), including an external scene's file. Leave out `clipId` to read every animation in the file, including a scene's parts that aren't clips. `name` is then the part's own words or its id, `onClip` says whether it moves a clip, and `startsAt` is when it begins in seconds. It returns the inline GSAP animations, each with an `id`, the source `version`, the elements each animation `targets`, and `reason`, `notices` and `sourceOnly` explaining limits. Read again after any conflict.

`motion_update` takes the same fields, with or without `clipId` as you read them, and `expectedVersion`, `animationId` and one `change`:

```json
{ "kind": "property", "side": "to", "name": "x", "value": 320 }
```

Use `side: "from"` for a `from` tween's properties or a `fromTo` tween's starting ones. Timing changes are `{"kind":"position","value":0.5}` and `{"kind":"duration","value":2}` in seconds, and easing is `{"kind":"ease","value":"power2.out"}`. Only values already written as literals can change. A shared selector edits every target it lists, and a target on a locked track refuses the edit. It edits `to`, `from`, `fromTo` and `set` calls on a named timeline, and standalone `gsap.set`. Each animation is judged by itself, so one in a loop doesn't lock the ones beside it, and each script on a page can have its own timeline. The target can be a selector, or an element kept in a variable that is set once, such as `const card = document.getElementById("card")`. `startReason` says why only `position` is locked, which happens when the script also changes the timeline's speed or start. Computed values, keyframes, motion paths, standalone `gsap.to`/`from`/`fromTo`, external JavaScript, and animations made in loops, functions or conditions stay in Source. Each update is one undo step and changes nothing else in the file.

When `motion_read` gives `fadeReason: null`, `motion_add_fade` adds a fade-in to the clip: pass `composition`, `clipId`, `expectedVersion` and a `frame` on the clip. It adds one linear opacity tween lasting half a second, or what remains of the clip, as one undo step.

## Parts of a graphic

`layer_text_list` takes `projectId`, an HTML `composition` (`index.html` by default) and a timed graphic's `clipId`. Leave `clipId` out for the elements outside every clip, as most of a scene's are. It returns the source `version` and `parts`: every element inside the graphic, or outside the clips, in source order, with its `id`, `name`, `tag`, `depth`, own `text`, `style` and `opacity`. `reason` says why its words can only be edited in Source, `replaced` that a script shows other words in their place later on, and `scripted` names the look fields a script sets, which `layer_text_update` refuses. A script in the file is no other obstacle. A part without an authored ID gets one such as `@2.0`, its place in the graphic or the composition, so list again after adding or removing elements. `layers` holds only the texts with an authored ID. Nested scenes are edited on their own.

`layer_text_update` takes the same fields, with the same `clipId` or none, and `layerId`, `expectedVersion` and any of `text`, `style` and `opacity`, and changes that part as one undo step. `layerId` is the `id` of a part or layer. `style` takes the same fields as `setClip.style`, which `timeline_commands` gives for `setClip`, written inline on the part, and `null` puts a field or the opacity back to the composition's styles. The clip must be on an unlocked track. List again after a conflict.
