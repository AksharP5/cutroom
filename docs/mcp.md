# MCP tools

The stdio bridge connects to a running local Cutroom server. It accepts only loopback HTTP origins. The local HTTP MCP endpoint is `/mcp`.

| Tool                                                            | Behavior                                                                    |
| --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `projects_list`                                                 | List registered project folders.                                            |
| `project_create`, `project_import`                              | Create a composition or register an existing folder.                        |
| `project_rename`                                                | Change a project's display name. Its folder, history and ID stay.           |
| `project_duplicate`, `project_duplicate_status`                 | Copy a project beside its folder as a background job, with fresh history.   |
| `project_read`                                                  | Read annotations, transcript metadata and the timelines.                    |
| `project_lint`                                                  | Lint every timeline: counts and findings, errors first.                     |
| `media_list`                                                    | List source files used by video and audio clips.                            |
| `media_files`                                                   | Find stills, video, and audio in the project, with length, size and rate.   |
| `media_view`                                                    | Inspect up to eight pictures from a video in Media.                         |
| `media_import`                                                  | Import files by absolute path through the local stdio bridge.               |
| `media_rename`, `media_remove`                                  | Rename a media file with its references, or move it to the trash.           |
| `source_read`, `source_write`                                   | Read source and save with its exact expected version.                       |
| `motion_read`, `motion_update`                                  | Inspect existing inline GSAP motion and edit one authored literal.          |
| `layer_text_list`, `layer_text_update`                          | Edit one authored text layer inside a timed graphic.                        |
| `annotation_add`, `annotation_update`, `annotation_remove`      | Add a new timed note, edit its content, or remove an unsent note.           |
| `review_list`, `review_add`                                     | Read the review queue or add a queued request.                              |
| `review_claim`, `review_complete`, `review_block`               | Start, finish, or ask a question about a queued note.                       |
| `review_reorder`                                                | Move a note before another or to the end (outside clients only).            |
| `review_withdraw`                                               | Withdraw a note cancelled by a newer message.                               |
| `review_accept`, `review_send_back`, `review_reply`             | Accept, send back, or answer notes (outside clients only).                  |
| `review_accept_all`                                             | Accept pending agent edits in a composition or project.                     |
| `review_restore`, `review_release`                              | Re-queue a withdrawn note or a stuck claim.                                 |
| `transcripts_list`, `transcript_import`, `transcript_edit`      | Read word timing, import a script, cut or restore words, tighten pauses.    |
| `transcription_start`, `transcription_status`                   | Run and inspect local transcription.                                        |
| `subtitles_import`                                              | Attach an SRT or WebVTT file to a media file as its transcript.             |
| `captions_list`, `captions_edit`, `captions_export`             | Read, add, regenerate, restyle and correct captions, and export SRT or VTT. |
| `variables_list`, `variables_preview`                           | Read a composition's variables, and set the overrides the viewer previews.  |
| `variables_set_default`, `variables_declare`                    | Write a variable's default, or declare one and bind it to a clip.           |
| `variables_instance_read`, `variables_instance_set`             | Read or save variable overrides on one mounted scene clip.                  |
| `fonts_list`, `fonts_add`                                       | List the project's and Google's fonts; download a Google font into it.      |
| `library_search`, `library_add`                                 | Find HyperFrames library items; add one as a scene clip with its files.     |
| `luts_list`, `lut_import`, `grade_save_lut`                     | List the project's LUTs, import a `.cube`, or bake a clip's grade into one. |
| `history_list`, `history_undo`, `history_redo`                  | Read project history and undo or redo this MCP session's edits.             |
| `timeline_read`, `timeline_edit`                                | Read the timeline in frames and apply a batch of commands.                  |
| `timeline_duplicate`                                            | Copy a timeline beside it, as one undo step.                                |
| `timeline_rename`                                               | Rename a timeline other than `index.html`, as one undo step.                |
| `timeline_create`                                               | Add an empty timeline at the main timeline's format, as one undo step.      |
| `timeline_format_preview`                                       | Check a proposed project format and report clip edge movement.              |
| `timeline_add_transitions`                                      | Add transitions between selected clips.                                     |
| `timeline_sync`                                                 | Line up camera and screen recordings of one take by their sound.            |
| `timeline_destinations`                                         | Read or set the destination tracks for Insert and Overwrite.                |
| `timeline_copy`                                                 | Copy clips and linked partners into the in-app clipboard.                   |
| `timeline_view`                                                 | Render up to eight frames, or report composition setup errors.              |
| `timeline_joins`                                                | Measure how each cut sounds: level at the edge, words cut, pauses kept.     |
| `clip_versions_set`, `clip_versions_list`                       | Give one clip several versions to choose between, and list them.            |
| `clip_version_show`, `clip_version_keep`                        | Show another version, or keep one and drop the rest.                        |
| `export_start`, `export_status`, `export_cancel`, `export_list` | Start, inspect, and cancel the editor's render jobs, and list past renders. |
| `audio_duck`, `audio_carve`, `audio_loudness`                   | Duck or carve a bed under the voice; normalize clips or the mix to LUFS.    |

Start with `projects_list` and retain the returned project ID. Before saving an existing file, use `source_read` and pass its exact version to `source_write`. To create a file and its parent folders, pass `expectedVersion: null`; an existing path is rejected with 409. A stale version is rejected. Cutroom's native connection can mutate only the project with its active run; every project mutation checks that token before writing, including source repair. Project creation, import and duplication create a project outside the current one and always require separate approval, even with Always allow enabled.

`source_write` only creates or edits composition source types: `.html`, `.htm`, `.css`, `.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`, `.tsx`, `.svg`, and `.json`. Any hidden path segment, agent instruction file, or tooling configuration such as `package.json`, `tsconfig.json`, or `vite.config.js` is refused with 403. Symlink targets follow the same rule. These server checks apply to agent and direct editor requests, regardless of approval or the saved grant. History cannot undo or restore protected instructions/configuration either.

`media_list` returns one row per used local audio or video file, ordered by `mediaPath`, with its clip use count. The default `limit` is 25, up to 100. Pass `nextOffset` as `offset` to continue. Use `timeline_read` for individual clip IDs and timing. It gives a video the browser cannot decode, such as HEVC, ProRes or DNxHR, a `proxy` field: the job state of the editing proxy the preview plays (`queued`, `running` with `progress` from 0 to 1, `done`, or `failed` with `error`). Asking starts it. While it runs, the editor plays that clip piece by piece and makes the part at the playhead first; `timeline_view` and exports read the original file. [Details](architecture.md#editing-proxies). Every video also has a `filmstrip` field in the same shape: the timeline's thumbnails, `done` once every one is made. Asking starts it.

`media_files` filters the project's files by name or relative path. Use the returned `path` for file operations such as `source_marks`. For `timeline_edit` insertion, pass the destination `composition` to `media_files` and use the returned `kind` and `src`. An insert that names a video as `image`, or an image as `video`, is refused with `unsupported`: "screen.mp4 is a video. Insert it as video." Each file also has `bytes`, its size on disk. Video and audio files add `duration` in seconds and `audio`, whether the file holds a sound stream, and video adds `width`, `height` and `fps`, so an agent can plan a cut without probing files itself. Stills, and files FFmpeg cannot read, have only `bytes`. Each page holds up to 100 results. Pass `nextOffset` as `offset` to read the next page.

`media_view` takes a video's project-relative `path` from `media_files`, and either `time` for one picture or `times` for up to eight. Times are seconds in the original video. Each preview JPEG is followed by its requested time, in request order. Cutroom snaps the seek down to its preview frame-rate grid, then asks FFmpeg for a picture. On variable-frame-rate footage, treat these as visual samples around the requested times. The tool works before you place the video and leaves the timeline and undo history alone.

`media_import` takes `projectId` and `paths`, an array of absolute paths to readable video, audio, or image files. It returns `files`, the imported paths under `assets/`. An occupied name like `recording.mp4` gets the next free name, such as `recording 2.mp4`. Cutroom hard-links files on the same filesystem when possible and copies the rest with no upload size limit. Imported files stay in Media when you undo an edit. Cancelling the tool during a copy discards the staged files.

Run it through the local stdio bridge using the MCP command shown in Cutroom. The bridge opens each source under its own filesystem permissions before Cutroom imports it. Source symlinks, directories, and special files are refused. The HTTP MCP endpoint accepts other tools from local clients and directs `media_import` calls to stdio.

`media_rename` takes a media file's project path and its new name with the same extension. The file stays in its folder, every reference in the project's sources follows it, and the rename is one undo step. `media_remove` moves a file to the project's `trash` folder and `history_undo` moves it back. A file used by clips, CSS backgrounds or composition scripts is refused with 409 and its use count; pass `confirmUsed: true` to remove it anyway, which leaves those clips in place playing nothing. Files already in `trash` are not media: neither tool takes them. [Details](editing.md#media-files).

`history_list` returns the newest 20 history entries by default, in chronological order within the page. Set `limit` between 1 and 100 and pass `nextBefore` as `before` for the next older page, until it is null. Entries include the author, `mine` for the calling session, `step` for edits that can be reversed, and the number of affected files. The caller's next undo and redo refer to the full project history on every page. `history_undo` and `history_redo` take `projectId` and act on that session's edits. Two connections with the same client name have separate undo histories. A new connection starts with an empty undo history. For explicit replay, pass the original `entryId` to `history_undo` or the exact undo ID to `history_redo`. Timeline edits return their ID in MCP structured content as `historyId`. Media Rename and Remove return the ID with the operation result. When an inverse conflicts with later work, MCP returns the edit IDs, labels, and authors in the way and leaves the files in place. Use the same optional `requestId` to retry a committed undo or redo after a lost reply.

`timeline_view` takes `frame` for one frame or `frames` for up to eight, and returns one JPEG per frame, each followed by a line such as `Frame 30 (1.000s)`. `width` scales each image down to that many pixels wide, keeping the aspect ratio, and never past the composition's size; without it, images are full size. A 480 px frame is about 4 KB against about 27 KB at 1920 px, and is enough to check layout, text and timing. Scaling uses FFmpeg, which exports already need. Captures can read individual indexed source pictures before a long file's editing proxy is ready, including separate seeks in the same clip. `levels: true` adds a JSON line after each frame number with what the editor's RGB parade shows, read from the full-size frame: each channel's 1st, 50th and 99th percentiles and mean from 0 to 255, as `{"levels": {"red": {"p1": 12, "p50": 122, "p99": 216, "mean": 118.5}, "green": {...}, "blue": {...}}}`.

`timeline_view` reports composition script and load failures as an error with the project-relative file and message instead of returning a misleading static frame. The editor shows the same failures in its header. A clip whose file is missing is not a failure: the frame draws without it, followed by a line such as `Media offline on V4: assets/take.mp4 is missing and draws nothing in this frame.` A file that is present but cannot be decoded, or a missing file inside a scene, is still an error naming it. Compiled script filenames remain available in callback locations and error stacks after setup, including timers, animation frames, event handlers and rejected promises. Unattributed failures say `unknown file` rather than guessing the root composition. Repeated errors are grouped per preview load, and dismissal lasts until the source reloads. Repair the source and request the frame again.

`timeline_joins` measures each place sound starts or stops on a track and changes nothing. A join is a cut between two heard clips, or a clip's edge beside empty time. A razor point whose second piece plays on from where the first stopped is counted as `seamless` and not listed. For the clip that ends (`out`) and the one that starts (`in`) it gives `levelDb`, the source's peak in dBFS over the 40 ms nearest the edge before clip volume and fades, from the waveform peaks; `word`, the transcript word the edge passes through with `lostMs`, how much of the word that clip no longer plays; and `gapMs`, the pause it keeps before its nearest word. `silenceMs` adds those pauses and any empty time between the clips. A source whose peaks are not made yet gives `levelDb: null` and `peaks: "peaks building"`; asking starts them and never waits. Without a transcript, `word` and `gapMs` are null. The reply counts every join in `from`/`to` (frames, half-open) and lists only flagged ones: `word` when an edge passes through a word, `loud` when a side is above -40 dBFS at the edge. `all: true` lists every join. Lists come 100 to a page, about 30 KB, so a 1,000-cut timeline answers in pages.

## Approvals

Cutroom tells its native agents which of its tools may run without asking. The rule follows what a call can change, not which tool family it belongs to.

| Asks                                                  | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Why                                                                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Never asks                                            | Reads: `projects_list`, `project_read`, `project_lint`, `media_list`, `media_files`, `media_view`, `source_marks`, `source_read`, `transcripts_list`, `transcription_status`, `captions_list`, `captions_export`, `variables_list`, `variables_instance_read`, `fonts_list`, `library_search`, `luts_list`, `history_list`, `review_list`, `timeline_read`, `timeline_format_preview`, `timeline_copy`, `timeline_view`, `timeline_joins`, `clip_versions_list`, `export_status`, `export_list`, `project_duplicate_status`                                                                                                                                                                                                                      | Nothing changes.                                                                                                                                  |
| Never asks                                            | Queue bookkeeping: `review_claim`, `review_complete`, `review_block`, `review_release`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | They only move a note between queue states in `.cutroom/review.json`, outside project content and undo history. No file, clip, or render differs. |
| Never asks                                            | View preferences: `timeline_destinations`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | It only chooses the destination tracks in `.cutroom/view.json`, outside project content and undo history. No file, clip, or render differs.       |
| Asks, until you choose **Always allow Cutroom edits** | Project edits: `project_rename`, `source_write`, `media_rename`, `media_remove`, `timeline_edit`, `timeline_duplicate`, `timeline_rename`, `timeline_create`, `timeline_add_transitions`, `timeline_sync`, `clip_versions_set`, `clip_version_show`, `clip_version_keep`, `transcript_edit`, `transcript_import`, `transcription_start`, `subtitles_import`, `captions_edit`, `variables_preview`, `variables_set_default`, `variables_declare`, `variables_bind`, `variables_instance_set`, `fonts_add`, `grade_save_lut`, `history_undo`, `history_redo`, `annotation_add`, `annotation_update`, `annotation_remove`, `review_add`, `review_withdraw`, `review_reorder`, `review_accept`, `review_send_back`, `review_reply`, `review_restore` | They change project files, note content, or cancel a request you made.                                                                            |
| Always asks                                           | `project_create`, `project_import`, `project_duplicate`, `media_import`, `lut_import`, `library_add`, `export_start`, `export_cancel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | They create a project, access files outside it, bring code in from the network, or cancel a running job.                                          |

Withdrawing a note cancels a review request, so it asks for permission like an edit. Shell commands, native file tools, and other MCP servers keep the agent's own permissions, including every write outside the project. Your own native ask rule for a Cutroom tool still wins over this table. Outside MCP clients decide for themselves; these rules apply to the agents Cutroom starts.

Timeline approvals show pending commands in order, with clip names and timecodes for the open composition. If it isn't open, Cutroom shows frame counts. Overwrite approvals show destination tracks and the affected range. Open **Details** to see the exact request.

## Project format

`project_create` accepts `width`, `height` and `fps`. Omit them for 1920 × 1080 at 30 fps. Width and height must be even, 240 to 7680 pixels per side, up to 7680 × 4320 pixels total. Pass FPS as exact integers, for example `{"num":60000,"den":1001}` for 59.94 fps or `{"num":60,"den":1}` for 60 fps. The new project's timeline is empty, with no clips to remove; its first clips set its length unless you pass `duration` in seconds.

For an existing project, read `timeline_read` for `revision`, `size` and `timeline.fps`. Pass that revision as `expectedRevision` to `timeline_format_preview`, along with `projectId` and `format: {width, height, fps}`. The result gives `movedEdges` and `maxShiftMs`. A refused change names the timing that cannot fit. Preview writes nothing.

Apply through `timeline_edit` with the same revision and a single command, for example `{"type":"setFormat","width":1080,"height":1920,"fps":{"num":60000,"den":1001}}`. This edits the main composition. Clip edges snap to the nearest new frame, with ties going to the later frame. Edges that would extend past the source snap inward. The media keeps its source timing. The reply always includes the full timeline and size, and the format edit is one undo step for the editor who applied it. Use the returned frame grid for subsequent edits.

## Timeline

A project's timelines are its root-level compositions: `index.html` is the main one, and `project_read` lists them all as `timelineFiles`, `index.html` first. Its `timelines` field is unchanged: each timeline's saved track, marker and In/Out settings, keyed by path. Every timeline tool takes `composition`, so pass a timeline's path to read, edit, view or export it. `timeline_duplicate` copies one, `index.html` by default, as one undo step and returns `{ composition, historyId }`. The copy keeps the file byte for byte, its tracks, markers and In/Out, its track view settings, and its transcripts and captions under new ids. `name` is the new file's name without `.html`, up to 200 bytes and without control or bidirectional characters (refused with 400); it defaults to `<name> copy`, or `<project> copy` for `index.html`, and a taken name gets the next number. Duplicate a timeline before a risky experiment and edit the copy, to keep the original cut intact. `timeline_create` adds an empty timeline with the main timeline's size and frame rate and returns `{ composition, historyId }`; without `name` it is `Timeline 2`, `Timeline 3` and on. `timeline_rename` takes `composition` and `name` and returns the new `composition`: tracks, markers, In/Out, view settings, transcripts, captions, review notes and edit attribution follow the file, and a timeline that plays it as a scene is pointed at the new name. It refuses `index.html` (400), a name in use (409), and a timeline being exported (409). [Details](editing.md#timelines).

Author root-level `.html` and `.htm` timelines as clip markup and timing data. Use the inspector or `timeline_edit` for clip style and motion. Keep the starter stylesheet and local GSAP script tag for offline scenes, and use `fonts_add` to add project fonts. Put custom stylesheets, scripts and event handlers with their markup in a scene under `compositions/`, then place that scene as a clip. `project_lint` and the editor's lint menu list this advice as notes with a file and line; it is not counted as a warning, so a stock HyperFrames folder lints as `hyperframes lint` does. Existing sources still open, preview and export. Lint reads the source as saved.

`project_lint` also warns, on a timeline, about edits that read as mistakes, each message naming the timecode: `sliver_gap` for one to three empty frames between clips on a track, listed once per gap with the clip after it; `scene_head_cropped` when a scene's camera box cannot show a head box set with `setSource`, once per file and scene with how many pieces share it; and `scene_empty_lead_in` when a run of Camera half pieces starts more than 0.25 s before a clip on a higher video track appears over it, or nothing does. Adjustment layers and captions do not count as that graphic.

`timeline_edit` never rewrites animation scripts. Root tween positions are absolute composition seconds; HyperFrames does not add `data-start`. Commands compare their actual before/after timelines, including ripples that trim and displace clips, and inspect attributable root animation whose origin changed or whose target was copied into a new clip. The edit result acknowledges the saved edit before inspection. For editor edits, a warning follows through the initiating tab's live project SSE stream. The page sends a fresh per-tab origin token with commands and the SSE connection; both the server and client filter it. Observer tabs stay quiet. For MCP callers, the warning follows as a `notifications/message` notification at warning level from `cutroom.animation`. Its data carries `event: "animation-left-behind"`, `projectId`, `requestId` from the originating MCP call, the saved timeline `revision`, `composition`, and `clips` with clip IDs and labels. No warning is returned in `timeline_edit`'s result. The result ends with one more text block saying what the edit did and naming its clips, such as "Extended still.png by 1 s"; the agent panel shows it as the call's row. Each command is described from its immediate before-state in the batch. An optional `label` stays literal text, limited to 120 characters, and follows the factual outcome as `Agent label: "..."`. Only the initiating editor tab shows a transient toast with Ask agent and Dismiss. Leaving the project clears it. MCP edits notify their caller without showing a toast in observer editor tabs. Sub-composition hosts never warn. Ask agent creates a Review note; no warning state is stored. Pure head/tail trims preserving origin stay quiet. Attribution is best-effort and may nudge on ambiguous scripts or miss unresolvable helpers. Prefer the clip-local [sub-composition authoring pattern](#animated-titles) below.

Timeline edits use frames at the composition's fps. Pass the `revision` from `timeline_read` to `timeline_edit` as `expectedRevision`; each successful edit returns the next revision. An ordinary edit returns that revision and what changed, so an agent can keep editing without reading again:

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

`changes.clips`, `changes.tracks`, `changes.markers` and `changes.authoredAudioGroups` each list `added` objects, `changed` fields by ID or track index, and `removed` IDs or indexes. Added clips include the new IDs of razor pieces, inserts and pastes. Empty groups and lists are omitted. `changes.range`, `changes.duration` and `changes.main` appear when the in/out range, timeline length or Main bus changes. `skippedClips` names clips an auto-select razor left whole, and `warnings` names clips on an edited track that track gain skips.

`timeline_read` takes optional `from` and `to` frames (half-open) and `tracks`, a list of track indexes. It returns every matching clip and the markers that overlap the frame range. Tracks, authored audio groups, the in/out range, duration and revision describe the whole timeline. The revision is valid for an edit anywhere.

An unfiltered read whose clips pass 64 KiB of JSON returns `timeline.clipSummary` in place of `timeline.clips`. A clip is about 530 bytes, so that is about 120 clips: a short edit reads as before, and a talking head cut into a few hundred pieces answers with the summary, which keeps the reply within what an agent's MCP client takes in one call. The summary gives the total clip count and each track's count, earliest clip start (`from`) and latest exclusive clip end (`to`). Empty tracks have a count of zero and null bounds. For example, if track 0 has clips between frames 0 and 29700, start with a window such as `{ "tracks": [0], "from": 0, "to": 600, "replyFormat": "compact" }`. Use smaller windows for dense tracks.

Both tools accept `replyFormat`. For reads, the default `"auto"` keeps the original shape while the clip details stay under 64 KiB of JSON. Past that, an unfiltered read returns the summary and a filtered read returns compact clips. `"compact"` uses compact clips when filters are supplied or the compact list fits in 64 KiB. For edits, `"auto"` tries the original delta first and then the compact delta. If both exceed the reply budget, the tool returns the saved revision, `changeCounts`, and `addedClipIds` if they fit. Read the affected frame windows or tracks for clip IDs and details. Explicit `"compact"` and `"legacy"` edit replies return all delta details, and `fullTimeline: true` or `setFormat` returns the full timeline.

Compact clip snapshots omit fields whose value is null. Read an omitted `playbackRate` as 1, `hasAudio` and `adjustment` as false, `enabled` as true, `fadeIn` and `fadeOut` as 0, `style` as `{}` and `fx` as `[]`. The rest of this guide describes those values by their original names. Explicit authored values such as `opacity: 1`, `volume: 0` and a media source start of 0 are included. In edit replies, compact `changes.clips.added` uses the same defaults. A `changed` entry always gives the new value, including resets such as `opacity: null`, `fadeIn: 0` or `fx: []`.

Compact edits group 16 or more clips whose sole change is the same shift in start time, so a moved clip can be missing from `changed`: read `shifted` as well. For `changes.clips.shifted: [{ "by": -30, "ids": ["shot-2", "shot-3", "…"] }]`, subtract 30 frames from the previous start of every listed clip. Each ID appears in either `shifted` or `changed`. A clip that also lost its opacity override, for example, keeps an absolute patch such as `{ "id": "shot-1", "start": 0, "opacity": null }` in `changed`. The next revision applies to all changes in the reply.

A batch applies in order and atomically. If one command cannot apply exactly, the response names its index and error code, and nothing is written. The command list is the `CommandSchema` union in `src/shared/timeline/schema.ts`. [Editing behavior](editing.md#timeline-commands) describes the ripple, link, and lock rules.

Gap, slip, slide and link edits use the same reply format. Each edit is one undo step:

```json
[
  { "type": "closeGap", "track": 0, "at": 95 },
  { "type": "removeRange", "from": 300, "to": 342, "ripple": true },
  { "type": "join", "from": "talk", "to": "talk-k7q2xa" },
  { "type": "slip", "clipId": "talk", "by": 12 },
  { "type": "slide", "clipIds": ["broll"], "by": -8 },
  { "type": "unlink", "clipIds": ["talk"] },
  { "type": "link", "clipIds": ["talk", "talk-sound"] }
]
```

The editor and MCP use the same ripple rule. The edit's targets ripple, as do unlocked tracks whose `syncLock` is on. Auto-select selects targets independently. Read `syncLock` in `timeline_read` and change it with `setTrack {index, syncLock}`. The reply and Changes row name other tracks that were cut, for example "also cut Voiceover in 23 places". A range delete or lift counts as aimed at its picture: the lowest video track it cuts, with that picture's linked sound, or the lowest track it cuts when it cuts no picture. The reply's `rippleCuts` lists each track index and name, the number of affected places, and the number of frames of content removed. A split that opens time contributes zero removed frames. Tracks that only shift have no cut to report. A `trim` with `ripple` or a slower `setTiming`/`setSpeed` speed that lengthens a clip lengthens what plays across its old edge on the other tracks rather than cutting it, as restoring a Script cut does, and the reply names a track where it leaves empty frames between clips, for example "left a gap on V2 in 1 place". Locked tracks retain their clips and timing. A `remove` with `ripple` closes the union of its clips' time, so it refuses with `unsupported` when that union would take a whole clip it isn't removing off any participating track, sync-locked followers included, for example "Would also remove 72 clips on V1, A1. Select them too, or lift with X." The refusal's `clipIds` names those clips: add them to the command's `clipIds`, or send `ripple: false`. When long clips in the command cause it, such as a bed sent with a shot, the refusal's `reason` is `long_selected`, the message says "because music.wav is selected", and `clipIds` names the long clips instead: drop them from the command. Otherwise `reason` is `removes_clips`. A ripple `removeRange` refuses only for whole clips on tracks with `autoSelect` off that follow through sync lock; turn `autoSelect` on there, or lift. When a linked partner of a clip in the range is also on such a track, the lift refuses too, so the message only suggests auto select. Script cuts (`transcript_edit`) are one ripple `removeRanges` over the words' frames, so other tracks move as that range delete moves them, including a clip wholly inside the words on an auto-select track. Restoring words is a ripple trim of the piece beside them, so other tracks follow as that lengthening trim does. The reply's last line is the Changes row's sentence, for example "Cut script words, also cut A2 in 1 place" or "Restore script words, left a gap on V2 in 1 place".

`closeGap` closes the gap around a frame on a track, rippling the target and unlocked tracks with sync lock on. It refuses if a participating clip is in the gap. `removeRange` cuts the marked time on unlocked auto-select tracks. With `ripple`, it also cuts and closes time on unlocked tracks with sync lock on. `removeRanges` takes several ranges, each in the timeline's frames before the edit, in one command: send it instead of a `removeRange` per range, which would need each range adjusted for the ones before it. With `ripple`, pass clip IDs in `shortenThrough` to trim their tails instead of splitting them where they span a whole range. Linked clips must be able to shorten together. `join` puts a razored clip and its linked partners back together when the second piece continues the first's source unchanged and the saved HTML proves joining preserves the authored picture and sound. `slip` shows later source with a positive `by` (earlier with a negative one), with linked partners unless `linked: false`. `slide` moves clips between their neighbours as one block, and the neighbours and their linked sound trim to follow. Keyframes and volume points follow slipped content as they do in a trim. Both refuse with how far the clip can go. A linked picture and sound that play different moments of their file carry `syncOffset` in reads and replies, the frames the clip plays its source later than its partner; moving it by `-syncOffset` or slipping it by `syncOffset` resyncs it. A clip with a speed ramp reads `speed: {points: [{frame, speed, ease}]}`: speed multipliers at clip-local frames, fractional where the lane was authored in seconds, changing on a log scale to the next point as `ease` says (`linear`, `ease-in`, `ease-out`, `ease-in-out`, `hold`, or `custom` for a shape authored in the source) and holding before the first and after the last. Its `playbackRate` does not apply; change it with `setSpeed`. Such a clip also reads `sourceOut`, the source frame on its last frame. [The rules](editing.md).

`timeline_read.timeline.tracks` includes empty tracks. Lifting, cutting, moving or overwriting their last clips keeps those tracks and their settings. Edits save the track list in `cutroom.json`, so reload and undo/redo preserve it. Audio tracks accept an optional `role` (`dialogue`, `voiceover`, `music`, or `effects`; pass `null` to return to auto inference from clip kind) via `setTrack`, which controls timeline waveform drawing and Resolve FCPXML audio roles and is refused with `track_kind` on video tracks. Each track carries `volume`, its linear gain (1 = 0 dB), which plays on top of every clip on the track in preview and export; set it with `setTrack` (`{ "type": "setTrack", "index": 2, "volume": 0.125 }` turns a music track down 18 dB, however many pieces its bed is cut into). A clip's `volume` stays canonical in `data-volume`. Track gain uses an independent `<hf-audio-group>` stage, including for embedded video sound and GSAP volume tweens. Each stage accepts up to +12 dB; clip and track gains can combine above +12 dB. A clip that already belongs to an authored audio group is excluded from track gain and carries a plain `trackGainWarning` in reads; an edit that changes its track lists it under `warnings`. Keep that membership intact and report the exclusion to the user, especially when setting track gain to zero. Track mute and solo still apply to those clips. Use each track's `index` to target an empty row with `insert` or `setTrack`; V1/A1 labels are display numbers within each kind. To remove an unlocked empty track, send `{ "type": "removeTrack", "index": 0 }` through `timeline_edit`. Occupied tracks refuse removal with `unsupported`; locked tracks refuse with `locked`. Remove clips first if you intend to remove their track. Track removal is undoable and leaves other tracks' indices unchanged. The editor offers the same command as Remove empty track in a track header's context menu.

Use `roll {from, to, by}` to move the cut between adjacent clips by a signed number of frames. The outer edges stay put. `swap {from, to}` exchanges adjacent clips without changing their lengths. Both include linked partners by default, with `linked: false` to edit just the named clips. For a J or L cut on a synced take, send one `roll` with `linked: false` per sound cut of the group, all with the same `by`, in one `timeline_edit`: the sound moves and the picture stays, as an Alt-drag does. Swap refuses cuts that touch a transition. `trim` also takes `linked: false`. To trim several tracks to the playhead, use `trimPlayhead {clipIds, edge, at, ripple}`. Equal ripple trims close time across all unlocked tracks, including clips that cross the removed time. A shortening ripple trim, or a faster `setTiming`/`setSpeed` speed, refuses with `unsupported` when it would take a whole clip off any track, naming the count and tracks, with their ids in the refusal's `clipIds`. Remove or move those clips first; a trim can also send `ripple: false`. Unequal trims ripple on their own tracks only when every other unlocked track has no clips after the first cut. Ripple refuses edits that would break linked sync.

`freeze {clipId, at, mode: "replace"}` holds the video on that source frame for the clip's original duration, keeping its position, linked audio, fades, transform, and keyframes. The default `insert` adds a separate silent two-second still and ripples the affected tracks.

### Audio buses and Main

A `timeline_edit` command such as `{ "type": "routeAudioGroup", "clipIds": ["dialogue-1", "dialogue-2"], "group": { "label": "Voices", "volume": 0.5 } }` creates a bus and routes both clips to it in one undo step. Omit `volume` to start at unity. Cutroom generates the group ID and returns it in `changes.authoredAudioGroups.added`. Pass that ID or another existing group ID as `group` to join it, or `null` to return to track mixing. The clips must have sound and be on unlocked tracks.

A clip's `authoredAudioGroupId` is its bus membership. `timeline.authoredAudioGroups` lists every bus, including ones with no members, as the mixer shows them:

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

`volume` is linear gain, `members` counts the clips routed to it on the whole timeline, and `automated` means an automation lane owns the bus's gain while it plays. `setAudioGroup` changes one bus in one undo step, and only the fields it names: `{ "type": "setAudioGroup", "group": "voices", "label": "Dialogue", "volume": 0.5, "muted": false, "solo": true, "fx": [{ "preset": "voice-clean" }] }`. `fx` takes the whole chain, as `setTrack.fx` does, and `"automation": null` clears the bus's lanes. Name the bus with `group`, or with `clipId` for the bus a member plays through; with `clipId`, pass `expectedGroupId` with the group ID you read to refuse the edit if the clip has since been rerouted. `{ "type": "removeAudioGroup", "group": "voices" }` deletes a bus and returns its clips to track mixing with their gain, fades, effects and automation. A muted bus drops every member in preview and export. Bus solo is saved in `cutroom.json` and exported like track solo: while any track or bus is soloed, a clip sounds when its track or its bus is soloed, and mute wins. A clip that references an undeclared bus keeps its membership and has no bus to edit. Edits are refused when a member is on a locked track or the declaration carries a `sourceRestriction`, such as a duplicate ID, members outside this timeline or an effect chain Cutroom cannot read. Editing a Cutroom bus in a reused scene edits the source template and applies to every instance.

`timeline.main` is the master bus over the whole mix: `{ "volume": 1, "fx": [...] }`, left out at unity with no effects. `{ "type": "setMaster", "volume": 0.8 }` sets Main gain, from -60 to +12 dB, and `fx` replaces its effect chain. HyperFrames has no master gain stage, so Main gain is written as the last gain effect of the root's `data-fx-chain`. A root marker identifies that effect, leaving existing authored effects intact. `main.fx` omits the fader gain. If Cutroom cannot read the root effect chain, `main.sourceRestriction` explains why a gain-only edit is refused. Edit replies list `changes.main` when it changes.

### Volume automation

A clip with sound can carry a volume envelope, which the editor draws as points on its gain line. Reads give it as `automation: { "volume": [{ "frame": 90, "gain": 1 }, { "frame": 150, "gain": 0.25 }] }`: clip-local frames (0 is the clip's first frame), and gain as a linear level on top of the clip's own gain, so 1 changes nothing and 0.25 is -12 dB. The level runs straight between points, and the first and last points hold before and after them. `lanes` names any effect-parameter lanes the clip also has, without their points. `automation` is `null` when the clip has none.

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

`setClip.automation.volume` replaces the whole envelope with the points given, in any order; two points on one frame are refused, and so is an envelope on a clip without sound. Frames may be fractional, as baked ramps read back. `[]` removes the volume envelope and keeps effect automation. `automation: null` removes volume and effect automation and preserves clip speed. The envelope multiplies with the clip's gain, its fades and its track's gain. It is clip-local, so it moves with the clip; a tail trim keeps it, and a razor or a head trim keeps the level at the cut but drops points before the clip's new first frame. A transition on a clip with an envelope crossfades with straight fades. A baked ramp may bend between its points; writing points back makes straight runs. Preview and export play the same envelope.

### Audio effects

A clip with sound, and a track, carry an effect chain in `fx`, in signal order. Reads list each effect as `{ "id": "n2", "type": "limiter", "params": { "limit": -6 } }`, leaving out parameters at their defaults; `enabled: false` marks a bypassed effect, `label` its name in the rack, and `preset` the preset that added it. `setClip.fx` and `setTrack.fx` take the whole chain:

```json
{
  "type": "setClip",
  "clipId": "voice",
  "fx": [
    { "preset": "voice-clean" },
    { "type": "limiter", "params": { "limit": -3 } }
  ]
}
```

An entry is an effect, `{ type, params, enabled, label, id }`, or a preset, `{ preset }`, which adds that preset's effects in order. An entry naming an existing `id` of the same type keeps the values it leaves out, so `{ "id": "n2", "type": "limiter", "enabled": false }` bypasses that limiter and changes nothing else; new effects get the next free id, `n1`, `n2` and so on. `[]` removes every effect. Types are `gain`, `peaking`, `lowshelf`, `highshelf`, `highpass`, `lowpass`, `compressor`, `limiter`, `truepeak`, `gate`, `saturate`, `bitcrush`, `pitchshift`, `delay`, `chorus`, `phaser` and `reverb`; presets are HyperFrames' `voice-clean`, `voice-broadcast`, `voice-warm`, `rumble-cut`, `room-gate`, `boom-tame`, `harsh-tame`, `telephone`, `radio-am`, `megaphone`, `lofi-tape`, `pa-system`, `intercom`, `doofus-worble`, `chipmunk`, `giant`, `monster`, `room-tight`, `room-natural`, `hall`, `slap-echo` and `dub-throw`. Parameters are numbers in the effect's own units within its range, or one of its choices; anything else is refused with the effect's range, and nothing typed reaches the audio graph as text. A chain holds up to 32 effects. A clip's chain is its `data-fx-chain`; a track's goes on its bus and processes every clip on the track except those with `trackGainWarning`. A clip without sound, or one whose authored chain Cutroom cannot read (`sourceRestrictions.fx` says why), is refused. Editing a chain keeps what a voiceover carve or HyperFrames Studio marked on the effects it keeps. Each command is one undo step, and preview and export play the same chain.

### Ducking and loudness

`audio_duck` lowers a bed under the voice. Name the `bed` clip and, optionally, its `voices`; without them, every other clip with sound that plays over the bed on another track and is not named like music, a score or an effect is a voice. Speech is found in what each voice plays (HyperFrames' silence detection, with pauses a third of a second or longer on the timeline counted as silence), and the bed comes down by `depth` dB (default -12) while any voice speaks: down over `attack` seconds (default 0.25) ending as speech starts, back up over `release` seconds (default 0.6) after it stops, and held down through pauses too short to come back up in. The result is the bed's volume points, multiplied into the ones it had, so they read back in `automation.volume` and can be dragged in the editor. A voice at any speed, or on a speed ramp, is read at its source's own speed and placed where the timeline plays it, and pauses are measured as the timeline plays them. The reply's `measured` lists the voices and how many stretches of speech were found.

`audio_carve` makes room in a bed for the voice without lowering all of it: the bed is cut only in the bands the voice speaks in, so it keeps its low end and air. `bed` and `voices` work as they do for `audio_duck`. `strength`, 0 to 1 (default 0.25), sets how deep the cuts are and how many bands they take. The cuts are peaking effects in the bed's `fx`, marked `carve`, and replace any an earlier carve wrote where those were; the settings go in HyperFrames' `data-fx-carve`, so HyperFrames Studio reads the same carve. The bands come from the voices' average spectrum as recorded, before their own effects, so they stay right when the voice clips move. The reply's `measured` lists the voices and each cut's `freq`, `gainDb` and `q`. One undo step.

`audio_loudness` normalizes with FFmpeg's EBU R128 meter, as gain only. With `clipIds`, each clip is measured as it plays at its file's own level and gets the clip gain that brings it to `target` LUFS (default -16), held at +12 dB; `measured.clips` gives each one's measured LUFS, true peak and the level it reaches. With `jobId`, a finished whole-timeline export from `export_start` is measured and a Loudness gain effect (id `loudness`) on the master bus is set so the next export reaches `target`; export again to deliver it. The master bus is `timeline.main`; its `fx` is the composition root's chain, which `setMaster` replaces as `setClip.fx` does a clip's, and Main gain stays after it. A range export holds part of the mix and is refused. Each call is one undo step. With neither, nothing changes: the timeline's mix is rendered without pictures and measured, the same figures the Mixer's Main strip shows and `GET /api/projects/:id/loudness?composition=` returns. The reply has `lufs` (integrated), `range` (LRA, LU) and `truePeak` (dBTP) after Main; `loudest` and `quietest`, up to three 3-second stretches above -50 LUFS as `{start, end, lufs}` in frames, end exclusive; and `stems.dialogue`, `stems.music` and `stems.effects` before Main, each with `lufs`, sample `peak` (dBFS) and its `tracks`. A track's role picks its stem; without a role, voice and camera sound is dialogue and other sound music, and a bus goes with most of its sound. `truePeak` is the mix before an export's peak guard, which lowers a mix that passes -1 dBTP. Each bus's render is cached before its fader, so a fader or Main change measures again in seconds; the first call on a long timeline waits for its sound to render.

In the editor, drops, moves and overwrite pastes that remove a whole clip show one short notice naming the replaced clip, with Undo. Media or a paste placed over part of a clip names it as partly replaced in the same notice. A clip moved over part of another, and a trim, stay silent.

### Titles

A title is words on screen with a preset entrance and exit: a lower third, a name, a heading. Add one with a single `insert` command whose `clip.kind` is `"title"`:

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

`mode`, `ids` and `clip.id` work as they do for media. A title goes on a video track. `clip.title` takes any of these, and fields left out take the default:

| Field      | Values                                                                                | Default      |
| ---------- | ------------------------------------------------------------------------------------- | ------------ |
| `position` | `lower-left`, `lower-center`, `lower-right`, `center`, `top`                          | `lower-left` |
| `font`     | a family the project declares with `@font-face`, or `null`                            | `null`       |
| `size`     | whole composition pixels, 8 to 2000                                                   | `64`         |
| `weight`   | `400`, `500`, `600`, `700`                                                            | `600`        |
| `color`    | `#rrggbb`                                                                             | `#ffffff`    |
| `align`    | `left`, `center`, `right`                                                             | `left`       |
| `plate`    | `#rrggbbaa` background behind the words, or `null`                                    | `null`       |
| `shadow`   | `{ "color": "#rrggbbaa", "blur": 0 to 200 px }` under the words, or `null`            | `null`       |
| `stroke`   | `{ "color": "#rrggbb", "width": 1 to 100 px }` outline outside the letters, or `null` | `null`       |
| `in`       | `{ "preset": "none" \| "fade" \| "slide" \| "scale" \| "wipe", "frames": n }`         | fade, 0.4 s  |
| `out`      | the same                                                                              | fade, 0.3 s  |

`lower-left`, `lower-center` and `lower-right` put the title's bottom edge 27% up a wide or square frame, above two caption lines, and 10% up a vertical frame.

The default size suits 1920x1080; pass a size for other compositions. `font: null` uses Instrument Sans if the timeline declares it and Inter otherwise. A font no `@font-face` rule in the composition or `index.html` declares is refused with the declared families, because preview and export can resolve a system font to different faces. New projects declare Instrument Sans, Oswald (condensed), Fraunces (serif) and Martian Mono (monospace). Add another with [`fonts_add`](#fonts).

`timeline_read` returns `title` on each title clip and `null` on every other clip. `timeline.fonts` lists the families the project declares, which are the ones `title.font` accepts and the inspector's Font menu offers; it is omitted when the project declares none. Change the look with `setClip.title`, which keeps the fields you leave out, and the words with `setClip.text`:

```json
{
  "type": "setClip",
  "clipId": "title-k7q2xa",
  "title": { "size": 72, "in": { "preset": "slide" } }
}
```

`shadow` and `stroke` are set whole: send both parts, or `null` to remove one. They let white words read over busy footage without a plate, for example `"title": { "stroke": { "color": "#000000", "width": 3 }, "shadow": { "color": "#000000b3", "blur": 12 } }`.

To give several titles one look, the way Copy style and Paste style do in the editor, read the source title's `title` from `timeline_read` and send it whole as `setClip.title` for each of the others in one `timeline_edit` batch, which is one undo step.

`setClip.title` on a clip that is not a title is refused with `unsupported`. `x`, `y`, `opacity`, scale, rotation and crop work as on any visual clip; `x` and `y` offset the title from its `position`, and a Wipe replaces the crop while it runs.

The entrance starts on the clip's first frame and the exit ends on its last. Tail trims, head trims, moves, ripples and pastes keep both there with no further command. When they are longer than the clip together, both shorten in proportion. A ripple through the middle of a title shortens it in place. A razor leaves the entrance on the first piece and the exit on the second, with `preset: "none"` at the cut, so the words run straight through it; set either again with `setClip.title`.

In the source a title is one text element marked `data-cutroom-title`, with each setting in a `data-title-*` attribute, and one `<style data-cutroom-titles>` block per composition that Cutroom writes and keeps current. There is no script and no extra file. A title must contain non-empty plain text, with `<br>` allowed for line breaks, and any named font must have an uncommented `@font-face` declaration in the composition or `index.html`. Invalid content, an undeclared font or an attribute value Cutroom does not write gives `title: null` and a reason in `sourceRestrictions.title`; the element stays on the timeline. Titles work in scene files as well as `index.html`.

### Style

`setClip.style` restyles any visual clip that is not a Cutroom title: an agent-written headline, a shape, an image, a video or a scene. Fields left out keep their values and `null` removes one:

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

| Field             | Value                                                     | Written as                                                                        |
| ----------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `fontFamily`      | a family in `timeline.fonts`                              | `font-family: "Oswald", sans-serif`                                               |
| `fontSize`        | composition pixels, 1 to 2000                             | `font-size: 140px`                                                                |
| `fontWeight`      | 100 to 900 in hundreds                                    | `font-weight: 700`                                                                |
| `letterSpacing`   | em, -1 to 2: 0.08 is 8% of the font size                  | `letter-spacing: 0.08em`                                                          |
| `lineHeight`      | multiple of the font size, 0.5 to 5                       | `line-height: 1.1`                                                                |
| `color`           | `#rrggbb` or `#rrggbbaa`                                  | `color: #ffcc00`                                                                  |
| `textAlign`       | `left`, `center`, `right`, `justify`                      | `text-align`                                                                      |
| `textTransform`   | `none`, `uppercase`, `lowercase`, `capitalize`            | `text-transform`                                                                  |
| `fill`            | a colour, or `{from, to, angle}` with colours and degrees | `background: #000000b3` or `background: linear-gradient(90deg, #ff0000, #0000ff)` |
| `borderRadius`    | pixels                                                    | `border-radius: 24px`                                                             |
| `shadow`          | `{x, y, blur, color}`, pixels and a colour                | `filter: drop-shadow(0px 4px 12px #000000b3)`                                     |
| `blur`            | pixels                                                    | `filter: blur(2px)`, after any shadow                                             |
| `width`, `height` | composition pixels                                        | `width: 480px`                                                                    |
| `objectFit`       | `contain`, `cover`, `fill`, `none`, `scale-down`          | `object-fit: cover`                                                               |

Text fields need a text element and `objectFit` a video or image; a clip of another kind, a title (use `setClip.title`) and audio are refused with `unsupported`, and so is a font no `@font-face` in the project declares. Every value is a number, a closed set or a colour pattern, so nothing an agent sends can add markup, an attribute, a `url()` or an expression to the file.

Each field is one declaration in the clip's own `style` attribute, appended after what is there; every other declaration stays byte for byte, and no stylesheet or script is touched. Inline style wins over the composition's stylesheets but not over its animation of the same property, so check with `timeline_view`. `timeline_read` returns `style` on each clip with only the fields set inline in the form above; a value written another way, such as `color: var(--accent)`, is left out and kept until that field is set. Shadow and blur share `filter`, so setting either replaces an inline filter written another way. A Cutroom dip transition animates `filter` while it runs, which hides a clip's shadow and blur for its length.

Preview and export draw the same style. A video or image whose only change is a `contain`, `cover` or `fill` fit keeps the direct FFmpeg export and the footage pipeline; any other style on it sends it to the browser, in preview and export alike.

Paint order stays the track order: a clip on a higher track draws over a lower one. There is no separate z-index, because one would contradict the timeline and turn off the footage pipeline and the direct export for the whole composition. Move a clip to another track to bring it forward or send it back.

### Colour grade

`setClip.grade` grades a video or image clip with HyperFrames' own grading, which the preview, `timeline_view` and every export draw alike. Fields left out keep their values, `0` resets a basic control, `null` resets a curve or removes the LUT, and `grade: null` removes the whole grade:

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
| `lut`         | `{src, intensity}`: a project `.cube`, applied after every other stage                                                                              |
| `intensity`   | The whole grade mixed with the ungraded picture, 0 to 1                                                                                             |

The stages run in that order on the picture as the browser decodes it, display-referred BT.709 RGB from 0 to 1; [details](architecture.md#colour-grading). To make a clip warmer, read its `grade` with `timeline_read` and raise `adjust.temperature`; check the result with `timeline_view`. Removing all grade stages removes the attribute. A secondary selection can be saved before its correction changes the picture. Audio, titles and other elements are refused with `unsupported`, as is a clip whose authored grade uses a preset, grain or an effect Cutroom does not edit (`sourceRestrictions.grade` says which). Each `setClip` is one undo step, and razor cuts and copies keep the grade.

`lut_import` copies a `.cube` 3D LUT from a full path on this computer into `luts/` and returns its project path for `grade.lut.src`. It accepts up to 65 points per axis and 16 MB, with every value a finite number within ±4, and writes a clean copy of what it read. `luts_list` lists the LUTs in `luts/`. `grade_save_lut` bakes a clip's whole grade into a new LUT there, at `size` 33 or 65 points, for the same look on other clips or in another editor; applied alone, it draws the grade within one level on average.

To grade the whole timeline, titles included, set its look: `{ "type": "setLook", "grade": { "adjust": { "temperature": 0.2 } } }`. `setLook.grade` changes `timeline.look` as `setClip.grade` changes a clip's grade, and `null` removes it. The look runs after every clip and track, and it always covers every frame: razor, ripple, trim, insert, append and `transcript_edit` cuts never split or shorten it, so there is nothing to extend after an edit. A `timeline_edit` reply that changes the look carries it as `changes.look`, `null` when removed. It renders as an adjustment layer above the top track, which `timeline_read` does not list as a clip or a track. Each `setLook` is one undo step. To turn an adjustment layer into the look, send `setLook` with its grade, `remove` the layer and `removeTrack` its emptied track in one call; the editor's "Make this the look" in the layer's menu does the same. Resolve timeline export leaves the look out for now, and says so in its notes.

To grade every clip of one file, set its source grade: `{ "type": "setSourceGrade", "src": "media/camera.mkv", "grade": { "lut": { "src": "luts/camera.cube" } } }`. `src` is the file as `clip.src` has it. `setSourceGrade.grade` edits `timeline.sourceGrades[src]` as `setClip.grade` edits a clip's grade, and `null` removes it. Every video and image clip of the file follows it, including pieces later split, pasted or inserted from the file: such a clip reads the source grade as its `grade` with `gradeFrom: "source"`. A clip with a grade of its own keeps it; `setClip.grade` on a following clip starts its own grade from the source grade, and `setClip.grade: null` returns it to the source grade. The grade is written once, as a HyperFrames `<hf-color-group>` the clips join, so one `setSourceGrade` is one small write however many pieces the file has, and the direct export and footage pipeline still draw the clips from source. A `timeline_edit` reply that changes a source grade carries `changes.sourceGrades`. Each `setSourceGrade` is one undo step. A clip in a colour group written by hand has `sourceRestrictions.grade` and does not join.

A colour-only grade on a video or still can stay in the direct FFmpeg export and the footage pipeline. To grade several clips together, or part of the timeline, insert a clip with `kind: "adjustment"` and omit `region`. Set its grade with `setClip.grade`. Each lower clip's grade runs before the adjustment grades the composite. MP4 applies the adjustment in FFmpeg over footage the direct exporter can draw. In an MP4, titles, captions and scenes such as Library blocks each draw on their own transparent layer over plain full-frame video, stacked in track order. A scene whose own styles use `mix-blend-mode` or `backdrop-filter`, a dip, Blur or other effect that needs the underlying picture uses whole-frame capture for its span, and `export_status` lists each such span with its reason in `captureNotes`. Resolve gets a rendered composite on the adjustment's track.

### Remove background

A video clip's `background` is null while it keeps its background. When it is removed, it reads `{"mode": "remove", "state": "running", "progress": 0.42, "shrink": 1, "soften": 1}`. `state` is `ready` (the cutout shows in preview and export), `waiting`, `running` with `progress` from 0 to 1, `needs-model`, or `failed` with `error`, which also covers a clip with no person or subject in it. Edit replies leave `state` out, except for the clips the edit itself changed.

```json
{ "type": "setClip", "clipId": "interview", "background": { "mode": "remove" } }
{ "type": "setClip", "clipId": "interview", "background": { "shrink": 2, "soften": 3 } }
{ "type": "setClip", "clipId": "interview", "background": null }
```

The edit lands at once, as one undo step, and the matte job runs after it. The `timeline_edit` reply carries each changed clip's background under `background`. Setting `{"mode": "remove"}` again on a clip whose matte failed runs it again. Shrink and soften need a removed background and take whole source pixels, 0 to 8. Audio, titles, scenes, images and adjustment layers have no background.

`matte_status` reports the model (`ready`, `missing` with `bytes`, `downloading`, `failed`), every job of the project (its source, frames, frames done, status and elapsed seconds), and each video clip's `background`. An agent that needs the cutout before rendering polls it, as it polls `export_status`, although an export also waits for missing mattes by itself. `matte_cancel` stops a job and keeps the frames already made. The clip keeps `mode: "remove"` until it is set to keep. `matte_download` fetches the 168 MB model. It reaches the internet, so it asks every time, even with Always allow on.

### Transitions

A transition sits on a cut between two video, image or audio clips on one track. Set it with `setTransition`, naming the clip that ends at the cut and the one that starts there:

```json
{
  "type": "setTransition",
  "from": "talk-1",
  "to": "talk-2",
  "transition": { "kind": "dissolve", "duration": 30, "alignment": "center" }
}
```

`kind` is `dissolve` (the default) or `dip`, to black and back. `duration` is in frames. `alignment` is `center` (the default), `start`, which begins on the cut, or `end`, which finishes on it. `transition: null` removes it. Linked partners that meet at the same frame get the same transition, so a shot's sound crossfades with its picture; `linked: false` sets only the named cut. Sound always crossfades on equal-power curves, whatever the kind.

Use `setTransitions` to set several explicit cuts in one command. Its `cuts` array takes objects with `from`, `to`, and a complete `transition` containing `kind`, `duration`, and `alignment`. List both the picture and sound cuts if you want to set both. Each entry must fit alongside the opposite edges as they stand when that entry is applied. If an entry fails, the whole edit is refused.

For default transitions, call `timeline_add_transitions` with `clipIds`, `expectedRevision` from `timeline_read`, and a `scope` of `both`, `video`, or `audio`. Scope `both` includes the selected clips' linked partners. Each cut must join two clips from the resulting selection on the same unlocked track. Picture cuts get one second and sound cuts a 2-frame crossfade, except where the incoming sound continues the outgoing clip's file at the same speed. A selected sound clip whose start or end touches nothing on its track fades in or out over 3 frames unless it already fades there. Pass `fades: {in, cross, out}` in frames to change the sound lengths; 0 turns a part off. The reply counts `measured.added`, `measured.kept` for existing transitions, `measured.skipped` for cuts without handles, `measured.shortened` for additions shorter than asked, and `measured.fadesIn` and `measured.fadesOut` for fades added. All additions share one undo step, named Batch fades for scope `audio`.

Both clips keep their start and length at the cut in `timeline_read`; each carries the transition, as `transitionOut` on the first clip and `transitionIn` on the second. A transition plays the media past each clip's edit point: the outgoing clip needs frames after its out point and the incoming clip frames before its in point, half each for `center`. A length that does not fit is refused with `out_of_bounds`, naming the longest that does and what limits it, such as "Only 13 frames fit at this cut: talk.mp4 has 6 frames of media before its in point." Stills have no limit.

A transition owns the fades on its edges: `setClip.fadeIn` or `fadeOut` there is refused. It stays on its cut through a roll, a razor elsewhere in either clip, and moves and ripples that keep the two clips together. A trim that leaves less room shortens it to fit. Moving either clip away, a trim that opens a gap, or deleting either clip removes it.

In the source each clip's element runs past the cut by its share of the transition, with `data-transition-in` or `data-transition-out` and their `-duration` and `-align` attributes. One `<style data-cutroom-transitions>` block ramps the picture: a dissolve fades the clip later in the document, and marks the other `-under`. Sound plays a generated `data-automation` volume envelope; a clip with its own volume automation keeps it and crossfades with straight `data-fade-in`/`data-fade-out` instead. Preview, `timeline_view` and export play the same attributes through the same runtime.

### Sync by sound

`timeline_sync` lines up recordings of one take, such as a camera and a screen recording, by their sound, as one undo step named "Sync by sound". Pass `clipIds` naming clips of two or more files, their linked partners come too, and `expectedRevision` from `timeline_read`. `cameraId` names a clip of the file that stays put; without it, the file whose role is `camera`, else the one on the upper picture track. Each file must be uncut and at normal speed.

The offset comes from the files' sound levels, matched over their whole overlap at 10 ms and refined at 2 ms. Every other file slides so the same moment plays together: whole frames by moving, the rest in its source in. When the camera's picture sits below the screen's and both picture tracks hold nothing else, the two trade tracks, so the camera is on the upper one. Every file is then linked into one group, cut where a file starts or ends so each piece holds every file or one. `setSource` records each file's take and, where it has none and the file has a picture, its role: `camera` for the camera, `screen` for the rest. A file's pieces start on the Camera [scene](#scenes) when it first becomes the camera or the screen. `timeline_read` returns them as `timeline.sources`, by `src`; `setSource {src, take, role, head}` changes one, and `null` clears a field.

The reply's `measured.synced` lists each other file's `offset` in seconds after the camera's start (negative is before), the same in `frames`, `confidence`, how many times the match beats any other, and `drift`, how far the last 60 seconds of the overlap land from the offset, in seconds. `measured.notice` says it in a line, such as "Synced. screen.mkv starts 3.40 s after camera.mkv." When no match beats every other by 1.5 times, the sync is refused with "Could not match the sound of camera.mkv and screen.mkv." In a synced take each file's clips measure their `syncOffset` against the camera's picture or sound in their link group, so an angle moved or slipped alone reads out of sync.

### Scenes

A synced camera and screen switch between five scenes. `setScene {from, to, scene}` sets one from frame `from` to frame `to` (exclusive), as one undo step:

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

On unlocked tracks, the take's linked groups are cut at `from` and `to`, and every video clip in between whose file has a `role` gets the scene, saved as `data-cutroom-scene`. Its position, scale, crop and enabled follow from the scene, the file's role and picture size, and the frame, so stock HyperFrames plays the same film; a hidden angle is disabled. The screen always shows its whole capture. The camera covers its box, moves in toward one source pixel per frame pixel while the head box with 10% to spare still fits, and centres on the head. A piece whose linked group lacks the other angle shows the angle it has, full frame. `timeline_read` returns `clip.scene`, omitted on a clip placed by hand.

`setSource {src, head: {x, y, width, height}}` sets where the camera's head and headphones sit, as fractions of its picture; the default is 0.33, 0.10, 0.34, 0.65. A role needs a file with a picture. A file's pieces start on the Camera scene when it first gets a role, except pieces a scene cannot place, and are released when its role is cleared. Changing a role, the head box or the project size places every scene clip again. When a role change leaves a take's camera on the lower of two picture tracks that hold only its camera and screen, the two tracks trade pieces.

`scene: null` releases the clips and leaves their position, scale, crop and enabled as they are. Refused: a range with no synced camera or screen clip ("No synced camera or screen clip between A and B"), a clip with position, scale or crop keyframes ("X has keyframed motion. Remove it or leave its scene at None."), a clip with its own width, height or a fit other than contain ("X has its own box or fit. Reset its box and set its fit to Contain, or leave its scene at None."), and Inset while the camera's track is below the screen's ("Inset needs the camera above the screen."). `setClip` on the position, scale, crop, enabled, keyframes other than opacity, width, height or fit of a clip with a scene is refused with "X is placed by its scene. Set the scene to None to place it by hand."

### Keyframes

Use `setClip.keyframes` to replace all of a clip's animation tracks in one edit. Each supplied track takes over its matching static field. Pass `null` to clear the tracks, with static values in the same command if needed. Use `setKeyframe`, `removeKeyframe`, and `moveKeyframe` for individual points.

Position, Scale, Rotation, Crop and Opacity can each be animated with keyframes on a visual clip. `timeline_read` returns them in `clip.keyframes`: per property, a list of `{ frame, value, ease }` in clip-local frames, where 0 is the clip's first frame, in the same units as the static fields. `keyframes` is `null` on a clip without any. A keyframed property has no static value, so its static fields read `null`:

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

Before its first keyframe a property holds the first value, and after its last the last one. `ease` shapes the motion from that keyframe to the next, as CSS does: `linear`, `ease-in` (starts slowly), `ease-out` (ends slowly), `ease-in-out`, or `hold`, which keeps the value until the next keyframe. `position` and `scale` values are `{ x, y }`, `crop` is `{ top, right, bottom, left }`, and `rotation` and `opacity` are numbers.

Three commands edit them, each one undo step in a batch:

```json
{ "type": "setKeyframe", "clipId": "logo", "property": "scale", "frame": 0, "value": { "x": 0.8, "y": 0.8 }, "ease": "ease-out" }
{ "type": "removeKeyframe", "clipId": "logo", "property": "scale", "frame": 0 }
{ "type": "moveKeyframe", "clipId": "logo", "property": "scale", "frame": 0, "to": 12 }
```

`setKeyframe` adds a keyframe or changes the one at that frame. Fields it leaves out of `value`, or the whole `value`, keep what the clip shows at that frame, so `{ "property": "position", "frame": 30, "value": { "x": 80 } }` moves only X. The first keyframe on a property replaces its static value, and `setClip` refuses a keyframed property. `removeKeyframe` takes one away; the last one leaves its value as the static value. `moveKeyframe` retimes one, keeping its value and ease. A new or moved keyframe must lie inside the clip and on a frame without another keyframe of that property.

Keyframing Scale or Rotation on a clip with a static Position keyframes the Position too, at the same frame. The runtime draws a static Position with GSAP, which would fold an animated scale or rotation into the clip's transform once and then draw it twice.

Keyframes stay on the content they animate. Moves and ripples carry them; trimming the head shifts them so each stays on its frame of footage, which can leave keyframes before the clip's first frame or after its last, where they still shape the motion inside the clip. A razor gives each piece the keyframes, so both pieces show what the whole clip showed. A transition draws over them: a dissolve fades from or to whatever the keyframes show.

In the source a keyframed clip carries a `data-cutroom-keyframes` attribute, `"opacity 0 0, 0.5 1; position 0 -200 0 ease-out, 0.666667 0 0"`, with times in seconds from the element's start. One `<style data-cutroom-keyframe-style>` block, which Cutroom rewrites with every edit and removes when no clip has keyframes, turns each attribute value into a CSS animation of the inline longhands `translate`, `scale`, `rotate`, `clip-path` and `opacity`. HyperFrames' CSS adapter seeks it in clip-local time, so preview, `timeline_view` and export draw the same frames, and no script is written. Cutroom titles and transitions run it first in their own animation list, so a title's entrance or a dissolve fades over the keyframed opacity. A clip whose own stylesheet animates it keeps that animation in place of the keyframes. Exports of a composition with keyframes use frame capture.

### Zoom, blur and highlight

`timeline_read` returns a clip's `region`, or `null`. On an ordinary clip it is a zoom of that clip. On an adjustment layer, a clip with `adjustment: true` that draws nothing itself, it is a zoom, blur or highlight of every picture on the video tracks below it while it plays:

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

`box` is in fractions of the composition frame, from its top left: divide pixel positions in a `timeline_view` image by the image's width and height. A zoom's box keeps the frame's shape: the box you send is centred in the smallest such box that holds it, kept inside the frame, and the zoom is `1 / width`, up to 10x, so leave a margin around what you zoom into. `in` is the frames from the clip's first frame over which the effect eases in, and `out` the frames before its last over which it eases back out; 0 starts it at full strength or holds it to the end. `ease` shapes both ramps: `linear`, `ease`, `ease-in`, `ease-out`, `ease-in-out`, `expo-in` (slow start, sharp finish) or `expo-out` (sharp start, slow finish). Blur uses `blur` (pixels) and `area` (`inside` or `outside` the box); highlight dims everything outside the box by `dim` (0 to 1) and blurs it by `blur`; both use `radius` and `feather` (pixels) for the box's corners and edge.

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

Fields left out of `region` take the effect's defaults: a 0.5 s `ease-in-out` ramp at each end for a zoom; blur and highlight show at full strength from the first frame to the last. A zoom on one clip, and any later change, is `setClip.region`, which changes only the fields it names; `null` removes it:

```json
{ "type": "setClip", "clipId": "recording", "region": { "effect": "zoom", "box": { "x": 0.2, "y": 0.3, "width": 0.4, "height": 0.4 }, "in": 20, "out": 0 } }
{ "type": "setClip", "clipId": "adjustment-2", "region": { "box": { "x": 0.25, "y": 0.1, "width": 0.3, "height": 0.3 } } }
```

Blur and highlight draw over the picture below them, so they are refused on anything but an adjustment layer. An adjustment layer has no position, transform, style or keyframes. Ramps stay at the clip's edges through moves and trims, and a razor keeps the ramp in on the first piece and the ramp out on the second, so the effect runs straight through the cut. Where two zooms over the same picture overlap, the one that starts later takes over. A freeze frame of a clip with its own zoom keeps the zoom on the still, at full strength.

In the source an effect is a `data-cutroom-region` attribute holding the region as JSON with its ramps in seconds, and an adjustment layer is an empty `<div class="clip" data-cutroom-adjustment>`. One `<style data-cutroom-region-style>` block, rewritten with every edit, draws them: a zoom moves each picture it magnifies toward the viewer under a perspective on its parent, through the `translate` longhand added onto the clip's own position and keyframes, so it zooms a moved, scaled or keyframed clip about the same point of the frame. Blur and highlight are a `backdrop-filter` on the layer, cut to the box or its outside by a clip path, or by gradients when the edge is feathered; a feather softens the corners as well, in place of `radius`. HyperFrames' CSS adapter seeks both in clip-local time, so preview, `timeline_view` and export draw the same frames. Exports of these frames use frame capture.

### Versions

For several takes on one thing, such as "give me 5 different animations for this line", put them on that clip as versions instead of placing five clips. Hover to preview each version and switch to the one you want to keep.

1. Write each version as its own sub-composition file with `source_write` and `expectedVersion: null`, for example `compositions/line-fan.html`, `compositions/line-wall.html`, each a whole scene with its animation in clip-local seconds and the clip's length, as [Animated titles](#animated-titles) describes.
2. Call `clip_versions_set` once with the clip's id and every version as `{ "name": "Card fan", "src": "compositions/line-fan.html" }`, with `src` written from the edited composition's folder. `active` picks the one shown first (default 0).

A scene clip keeps its id. A title or text clip gives way to a scene clip in its place, on the same track with the same start, length and name, and the reply's `clipId` names it. An image clip takes image files instead. Video and audio clips are refused.

`clip_versions_list` gives each version's `index`, `name` and `src`, and `active`, the index shown. `clip_version_show` makes another the active one, by index or name, and `clip_version_keep` keeps one (the active one when `version` is left out) and drops the rest from the clip; their files stay in the project. Each is one undo step. `timeline_read` shows the same list as `versions` on the clip, and `timeline_edit` takes the same changes as `setVersions`, `setVersion` and `keepVersion` commands. Two more commands have no tool of their own. `addVersion` adds a take to a footage or audio clip: without `version` it copies the shown take as `Take N`, and with `version: { name, src, sourceIn? }` it adds that file, where `sourceSeconds` can give the In instead. `renameVersion` takes the clip, the version's index and a new `name`.

Only the active version plays in preview and export, and only its file is linted and mounted. Names are 1 to 60 characters of plain text, distinct on the clip, and a clip holds 2 to 12 versions with a file each. A version's file must be inside the project and outside hidden folders.

Moves, trims, ripples, transitions, keyframes, copy and paste keep the versions with the clip. A razor leaves every version on both pieces, each showing the version the clip showed, so either piece can then show another.

For alternatives of footage, music or voiceover, put the takes on the existing clip as versions. Use a local file of the clip’s kind and an optional `sourceIn`, the In in source seconds. It defaults to the clip’s current In for the clip’s own file and to zero for any other file. For example, `{ "name": "Wide", "src": "cam-b.mp4", "sourceIn": 0.5 }` starts half a second into that shot. Cutroom stores the In as source frames at the file’s measured frame rate, or the composition’s for audio, so a read can differ from what was sent by less than a microsecond. The clip keeps its timing, speed, effects and look. Send versions for linked picture and sound to the picture.

`timeline_read` and `clip_versions_list` include `sourceIn`, in seconds, and `fits` for media versions. A version that is too short stays in the list and the edit answers with a warning. Showing that version returns the shortage. Offline versions show `offline: true` and are unavailable. When a requested initial version is too short, a fitting version is shown instead. Slipping changes only the shown version’s In. Head trims and cuts shift each version’s In in source time.

### Animated titles

For motion the presets do not cover, write the animation yourself as below.

Cutroom never rewrites root animation scripts. Moves can leave their absolute positions behind; new razor pieces and pasted copies also have new IDs that root tweens may not target. Give each animated title its own sub-composition file instead. The HyperFrames runtime places a nested composition's timeline at its host clip's start, so every edit carries the animation with it.

On a fresh project, keep the `<script src="assets/vendor/gsap.min.js"></script>` that a new project's `index.html` carries. New projects carry the pinned GSAP distribution with its license notice, so preview, thumbnails and export work offline. Projects created before Cutroom shipped GSAP, and imported projects, have no local copy, and their titles stay static while `timeline_view` still succeeds. To fix one, copy `node_modules/gsap/dist/gsap.min.js` from the Cutroom install (the pinned build, with its license header) to `assets/vendor/gsap.min.js` in the project, then add `<script src="assets/vendor/gsap.min.js"></script>` to `index.html` before any script that uses GSAP.

First call `source_write` with `path: "compositions/lower.html"`, `expectedVersion: null`, and the second HTML block below as `content`. Then place it with one `timeline_edit` insert, `{ "type": "insert", "track": 2, "at": 180, "clip": { "kind": "composition", "src": "compositions/lower.html", "duration": 180 } }`, which writes the first HTML block for you. Or `source_read` the root, insert the host clip inside its `main` by hand, and save it with that read's exact version. Keep the rest of the page. Verify the entrance with `timeline_view` at frames 180, 185 and 195 on a 30 fps project, then export the same range.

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

Tween positions are clip-local seconds. Anchoring the exit to `out` keeps the fade-out when the clip is shortened. A razor cut through the title then fades the first piece at the cut.

`timeline_copy` takes `projectId`, `composition`, `expectedRevision`, and `clipIds`. It returns `{id, clips}` with every linked partner included. The server keeps the copied source bytes, so the snapshot survives cuts, source edits, and timeline switches in the same project until the server restarts. It refuses source-restricted clips by name without changing files or history.

Paste through `timeline_edit` with `{ "type": "paste", "clipboardId": "<id from timeline_copy>", "at": 120, "mode": "overwrite" }`. The earliest copied clip starts at `at`; other clips keep their relative timing. Picture and standalone audio keep their source tracks. All properties and source offsets are retained. New clips have fresh ids and new links within the copied group. Optional `ids` uses the same engine minting rules as razor pieces. Overwrite is the default and clears each copied picture or standalone audio interval on its own track, leaving gaps intact. Linked sound follows the same routing as media drops: it replaces the overwritten picture's partner interval, otherwise uses the first unlocked picture-sound track free over the full sound span, creating a track if needed. It never cuts another pair's sound through the fallback. Both paste modes select all new clips in the editor. `mode: "insert"` opens the full copied span once, splitting spanning clips and shifting unlocked tracks. Restricted spanning clips refuse the entire paste and name the track. Each paste is one undo step. For Cut, copy first, then send `remove` with `ripple: false`.

Snapshots are project-scoped and cannot be pasted into another project. Destination timelines must use the same frame rate. Relative media paths are rebased when the destination composition lives in another folder. Copies carry their element markup and use a matching audio bus at the destination’s current gain. A Cutroom-created group needs a matching declaration in the destination timeline. Otherwise the pasted clip returns to track mixing. Hand-authored audio group references keep their source markup. Styles and scripts belonging to the source composition remain there.

`insert.mode` intentionally defaults to `"place"`, which refuses overlaps. UI Media-panel drops default to overwrite; agents must explicitly pass `mode: "overwrite"` to replace destination frames. `mode: "insert"` splits and shifts unlocked tracks.

To place part of a file, as Insert and Overwrite do from the source viewer, give the range as `clip.mediaStart` in source seconds and `clip.duration` in timeline frames: `{ "type": "insert", "mode": "overwrite", "track": 0, "at": 240, "clip": { "kind": "video", "src": "assets/interview.mp4", "mediaStart": 2, "duration": 90 } }` places three seconds starting two seconds into the file on a 30 fps timeline. A range that runs past the end of the file is refused with `out_of_bounds`. `source_marks` takes `projectId` and a project-relative media `path` and returns `{ in, out }` in source seconds, with exclusive Out. The response also includes `identity.size` and `identity.duration`; duration is the full file length, or five seconds for a still. Either end is `null` when unmarked; use 0 for an unmarked In and the file duration for an unmarked Out. Pass In as `clip.mediaStart` and convert the range length to timeline frames for `clip.duration`. The tool only reads the saved range; `timeline_edit` already places any explicit range, so there is no separate mark-setting tool.

Source marks persist per project in `.cutroom/view.json`, outside timeline undo history. Each path keeps one entry identified by file size and media duration. Touching, copying or restoring identical media keeps the marks. A changed size or duration starts unmarked; removed files leave one dormant entry and reads return not found. Source-mark saves carry the identity read by the editor; a save for a replaced file is refused with 409. Saves from one editor are serialized per project/file and pending values coalesce across navigation. Superseded reads cannot replace newer choices or cross-tab updates. Network and 5xx save failures retain the latest queued value and retry on the project SSE reconnect or when the file is reopened. An identity conflict drops the rejected value. Valid entries survive malformed neighbours; truncated JSON uses defaults. Source position is not saved; opening a file seeks to its In mark.

Queued view preferences live in the tab's memory. Closing the tab before a value is sent loses it. If two tabs edit the same file's marks simultaneously, request arrival order wins, rather than the time of the latest human action.

Video with sound becomes a muted picture and a linked audio clip. Overwrite routes sound to the overwritten picture's linked audio track, even when a different picture-sound track comes first. A locked partner track or pictures with partners on different audio tracks refuse the edit. With no linked partner under the drop, routing falls back to the first unlocked audio track that holds only linked picture sound and is free over the whole interval, creating one if needed; the fallback never cuts existing audio. Place and insert also require room for the full interval after any ripple. A gap on a music or voice track does not qualify. Silent video and `clip.muted: true` stay video-only. `linkedAudio.id` optionally names the new sound clip. `linkedAudio.track` sends the sound to that audio track instead of routing it: overwrite replaces what is there, insert opens it with the other rippled tracks, and place needs room. A video track is refused with `track_kind`.

`timeline_destinations` takes `projectId` and `composition` and returns `{ video, audio, videoEnabled, audioEnabled }`. The indexes remember the chosen tracks; the booleans say whether Insert, Overwrite and Media menu placement include incoming picture and sound. Omitted enable flags default to true. Pass `video` or `audio` to choose a track, and `videoEnabled` or `audioEnabled` to turn a kind on or off. Turning one off keeps its track. The open editor follows at once. An index of the wrong kind or a missing track is refused with `not_found`. These preferences live in `.cutroom/view.json`, outside undo history.

`timeline_edit` uses explicit commands and never reads these preferences. Respect the returned enable flags when constructing placement: with both on, insert video on `track: <video>` and use `linkedAudio: { track: <audio> }`. With audio off, set the video's `clip.muted: true` and omit `linkedAudio`. With video off and audio on, insert `kind: "audio"` from the same source and marked range on `track: <audio>`. Skip placement when no kind present in the source has an enabled destination.

`setSpeed` sets a clip's speed in one undo step, with its linked partners unless `linked: false`. Give one of `speed`, `points` or `preset`:

```json
{ "type": "setSpeed", "clipId": "broll", "speed": 0.5 }
{ "type": "setSpeed", "clipId": "broll", "points": [{ "frame": 0, "speed": 1 }, { "frame": 90, "speed": 0.25, "ease": "hold" }] }
{ "type": "setSpeed", "clipId": "broll", "preset": "slow-mo-hit", "at": 96 }
```

`points` replaces every point. Frames are clip-local, and `ease` (`linear`, `ease-in`, `ease-out`, `ease-in-out` or `hold`) shapes the change to the next point. Leaving `ease` out means linear, except on a point already at that frame with a custom shape, which keeps it. Two points on one frame are refused; Hold covers an instant change. A ramp keeps the edited clip's length and first source frame. All linked clips share one curve and keep their source offsets. Clips with the background removed refuse ramps. A ramp that runs past the end of the source is refused with the frame where it runs out and the most the edited point can take, in timeline frames, such as "runs past the end of its source at frame 283; the most the point at frame 270 can take is 174%". `preset` is `speed-into-cut`, `speed-out-of-cut`, `slow-mo-hit`, `speed-through` or `ease-in-out`. `slow-mo-hit` aims at `at`, a clip-local frame from 0 to the clip's last frame, defaulting to the middle. Only Slow-mo hit uses `at`. The picture stays at the hit, at 25% when the source allows. If the source runs short, `notices` reports the lower hit speed or the cap on the surrounding speeds. A preset that can't fit distinct points in the clip reports that the clip is too short. `speed` with no points on a constant clip is `setTiming.playbackRate`, which resizes and ripples; on a ramp it removes the points at the clip's length. `speed: 1` resets. Describe a ramp to the user in their words, such as "slowed to 25% on the punch".

`setClip.opacity` sets static inline opacity from 0 to 1, canonical to six decimals; `null` removes the inline override. `setTiming` sets constant `playbackRate` or `mediaStart` in source seconds. Changing rate preserves the source span to the nearest timeline frame, resizes linked clips unless `linked: false`, and ripples following time on unlocked tracks. Setting source in alone keeps timeline duration. Speed changes refuse clips with a rate lane; use `setSpeed`. Both use the same commands and undo history as the inspector. Timeline reads include `agentChanges`, the clips still marked for review. A clip a ripple only cut on another track, such as a bed across the cut, is left out of it; its cut is in `agentMarks`. Each mark gives the `frame` where a pending ripple closed and its edit's `label`; a mark left by a single ripple `removeRange` or `removeRanges`, which is what a Script cut makes, also gives `length`, the frames it removed, and `words`, the script words it cut, shortened past 60 characters. A clip no command named counts as only cut when nothing but its timing, source in, fades and other edge fields changed, or when it is a piece split off such a clip; clips the batch inserted, pasted or froze always count. `timeline_read` with `clipEdits: true` adds `clipEdits`, the recent direct and agent edit ledger behind it; MCP replies leave it out otherwise, because it grows with every edit. The editor timeline route includes it only when requested with `clipEdits=1`. The Inspector and Review request grouped detail separately.

`setClip.x` and `setClip.y` are additive offsets in composition pixels, canonical to six decimals, not absolute canvas coordinates. Positive X moves right and positive Y moves down. Null or zero clears that axis; reads return null when an axis has no offset. `{type:"setClip", clipId:"title", x:null, y:null}` resets both in one undo step. Only the named visual clip moves; linked audio has no position and rejects position edits.

`clip.text` is a text element's words: its text nodes, with `<br>` read as a line break and whitespace collapsed as HTML renders it by default. Inline `white-space: pre-line` preserves source newlines. Multiline text whose whitespace depends on stylesheets or inheritance retains its source newlines and is source-only when the parser cannot establish its cascade. It is null for media and for elements with no text. `setClip.text` replaces those words in the source, HTML-escaped, with each newline written as `<br>`; the whitespace around them stays as authored. One call is one undo step, named "Set text to …" in history, and the editor's inspector uses the same command:

```json
{ "type": "setClip", "clipId": "headline", "text": "Spring\nlaunch" }
```

The edit is refused with `unsupported`, and nothing is written, when the clip's `sourceRestrictions.text` gives a reason: the text has markup inside it (the read still returns the flattened words), it keeps exact spacing or has uncertain multiline whitespace, the element has no closing tag, or a script in the composition writes it by id. That last check finds `textContent`, `innerText`, `innerHTML` and similar writes on the element, directly or through a variable it was read into, and GSAP `text` tweens. A script that reaches the element another way can replace the saved words. The edit still commits. Verify the result with `timeline_view` at relevant frames. In the editor, Text warns at the shown timecode when the selected clip's rendered words differ from the committed text, after settled paint and on later seeks. That warning never blocks editing. Empty text is refused; remove the clip instead.

The pinned HyperFrames 0.9.26 runtime composes `data-x`/`data-y` minus captured `data-hf-edit-base-x`/`data-hf-edit-base-y` with authored CSS position, transforms and GSAP animation. Cutroom captures both existing baselines on the first edit. The runtime reapplies offsets after seeks in preview and render.

`setClip.scale` sets both scale axes and `scaleX` or `scaleY` one, where 1 is the clip's own size, from 0.01 to 100; `rotation` is degrees clockwise; `crop` takes any of `top`, `right`, `bottom` and `left` in pixels of the clip's own box, keeping the edges it leaves out. Both work about the clip's centre. Reads return `scaleX`, `scaleY`, `rotation` and `crop` (all four edges); each is null when unset, and 100%, 0° or a zero crop clears it. `{ "type": "setClip", "clipId": "talk", "scale": 1.1 }` is a 110% punch-in; `{ "type": "setClip", "clipId": "cam", "scale": 0.3, "x": 600, "y": -300, "crop": { "left": 200, "right": 200 } }` is a cropped picture-in-picture. They are written as the inline CSS longhands `scale`, `rotate` and `clip-path: inset()`, which the browser applies after Position's `translate` and before the clip's authored `transform`, so they compose with authored CSS and preview and export draw them the same way. Crop never changes layout. An inline value Cutroom cannot read exactly, such as `var()`, a 3D rotation or a clip-path that is not a pixel inset, is kept through other edits; `sourceRestrictions.transform` says why, and scale, rotation and crop edits on that clip are refused with `unsupported`.

A composition's own animation can override Position, Scale, Rotation and Crop. Commands still save the values. Use `timeline_view` frames to verify the result. In the editor, Transform warns at the displayed timecode when the selected clip's translate differs from the runtime's composed value, or scale, rotation or zoom changes the offset's composition-pixel size; when its computed scale, rotation or clip-path differs from the saved value; or, once GSAP has parsed the clip and folded those values into its own transform, when a GSAP tween that sets scale or rotation has started. The warning names the properties, clears when they hold again and never blocks editing.

`label` is the past-tense summary shown in history and in the inspector's Changes list. Omit it and the edit is named from its commands, the same way the editor names its own edits (for example "Moved 15 frames right" or "Set gain to -6.0 dB").

Use `{ "type": "freeze", "clipId": "shot", "at": 90 }` to insert a two-second still of the local SDR video's source frame. `at` must fall strictly inside the clip. Linked partners that span the cut need a constant playback speed. Sound pauses during the still, and the right halves and later cuts on the participating tracks move with the hold. The edit returns the still and the split pieces in `changes.clips.added`. Undo and redo include the generated PNG.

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

New pieces get ids no clip in the project has had, such as `talk-k7q2xa`. To edit a piece in the same batch that cuts it, name it, with a list per source clip in the order the command cuts it (a ripple through several ranges cuts a spanning clip once per range, last range first): `{ "type": "split", "at": 90, "ids": { "talk": ["talk-end-q3x8"] } }`. A name must never have been used in the project, even by a clip that was deleted or undone; any other name is refused with `duplicate_id`, so add a suffix of your own that is unlikely to repeat.

## Fonts

`fonts_list` returns `declared`, the families `index.html` declares, and `google`: Google Fonts families whose name contains `query`, most popular first, up to `limit` (30 by default), each with its category and the weights it offers from 100 to 900.

`fonts_add` takes `family` exactly as `fonts_list` spells it and `weights`. It downloads one TrueType file per weight into `assets/fonts` and declares each with an `@font-face` rule in the `<style data-cutroom-fonts>` block of `index.html`, as one undo step; undo removes the files too. The family is then in `timeline.fonts`, so `title.font` and `setClip.style.fontFamily` accept it. Preview, `timeline_view` and export load the local files and never fetch a font while rendering. Weights already added are skipped. A family `index.html` declares outside that block is refused with 409. Offline, both tools fail with `Couldn't reach Google Fonts. Check your connection and try again.` and nothing is written. Import local font files from the inspector's Font menu.

Cutroom reaches only Google's catalogue (`fonts.google.com/metadata/fonts`), its CSS API (`fonts.googleapis.com/css2`) and font files on `fonts.gstatic.com` whose address has Google's shape; a reply naming any other address fails before it is fetched. Redirects are refused, every reply has a size limit, and each file must be `font/ttf` with a TrueType signature, at most 20 MB. The `@font-face` rules are written from the parsed family, weight and file name, never copied from Google's CSS. Nothing from the project is sent.

## Captions

Captions come from a transcript: transcribe a clip with `transcription_start`, import word timings with `transcript_import`, or import an SRT or WebVTT file with `subtitles_import`. Then one `captions_edit` call adds them:

```json
{
  "projectId": "…",
  "edit": { "action": "generate", "transcriptId": "…", "style": "karaoke" }
}
```

`edit.action` is one of:

| Action      | Fields                                 | Does                                                                                                                                                                                              |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `generate`  | `transcriptId`, `style?`               | Without captions, writes them and places one Captions clip on a new track with `autoSelect` off. With captions, rewrites them to follow the words where they now play.                            |
| `style`     | `transcriptId`, `style`                | `karaoke` (each word lights up as it is spoken), `highlight` (a colour block behind the spoken word) or `plain`. Timing stays.                                                                    |
| `font`      | `transcriptId`, `font`                 | A family the project declares with `@font-face` (`fonts_list`; add one with `fonts_add`), or null for the default: Instrument Sans where the timeline declares it, otherwise Inter. Timing stays. |
| `word`      | `transcriptId`, `wordId`, text         | Changes how captions show one word. The transcript keeps its own text, and regenerating keeps the correction.                                                                                     |
| `transform` | `transcriptId`, `wordIds`, `transform` | Sets the selected words’ X and Y offsets in composition pixels, uniform scale and rotation in degrees. Omitted fields stay as saved. Pass null to reset.                                          |

Each call is one undo step and answers with the same view `captions_list` returns: the captions clip id and file, the style, `font` (null for the default), `fonts` (the families its timeline declares, which `font` can name), each line in composition seconds, `edits` (corrected words by id), and `stale`. Invalid input is refused before anything is written.

The captions file is `compositions/captions.html` beside the composition (`captions-2.html` and so on when taken): a HyperFrames sub-composition of timed lines, one `<div class="caption-group clip">` per line with a span per word, and one stylesheet. It has no script: each line runs one clock animation that its words read to show which is spoken, the runtime's CSS adapter seeks that clock in the line's time, and only the line on screen keeps a live animation, so the viewer, `timeline_view`, frame capture and export draw the same frame however long the captions run. Its host clip carries `data-track-kind="captions"`, which HyperFrames lint and Studio read as the one caption track. Transcript text is written as escaped text, never markup.

Lines break at sentence ends, at pauses of half a second, and at the end of each imported subtitle cue. Longer phrases split into the fewest lines that fit 42 characters (24 on a vertical frame), as even as they can be, preferring a clause end. A line stays up 0.6 s after its last word unless the next line starts sooner; an imported cue keeps its own end. Lines sit at the bottom of the title-safe area, 10% in from each edge, and 28% up on a vertical frame.

Captions stay in step with edits this way:

- Script cuts and restores (`transcript_edit`, or Cut in the Script panel) are timeline edits: a ripple range delete of the words' frames, and a ripple trim of the piece beside them. Cut and Tighten trim the tails of other media spanning a removed range unless it contains an automation point or keyframe, or crosses a changing curve. Media linked to the take cuts in sync with it, as does footage from a file whose picture runs alongside more than half of the take, counting what earlier cuts took out of both, such as an unlinked screen recording or second camera, and its sound. They rewrite the transcript's captions in the same Undo step. Corrections stay with their word IDs. Cutting every word returns an empty cue list until words are restored.
- Importing a transcript again rewrites its captions to the new words in the same Undo step, and clears their corrections and transforms, which named the old words.
- Other timeline edits that change where the words play, such as a ripple delete, move, trim or mute of the footage, rewrite the captions the same way in the same Undo step. A razor leaves them as they are. On a locked Captions track, or one with sync lock off, they stay as they were and `captions_list` reports `stale: true`; call `generate` again. The Script panel shows **Update captions**.
- Regenerating moves the captions clip to hold the lines and rewrites the file, so hand edits to the captions file are replaced. Word corrections, the style, the font, and the clip's look in the inspector stay. A captions file Cutroom cannot read back is refused rather than overwritten; undo the hand edit, or remove the captions clip and generate again.

`captions_export` returns `{ format, filename, text }` for `format` `srt` or `vtt`: one cue per line, in the seconds of the composition the captions play in, clipped to the captions clip if it was trimmed. WebVTT escapes `&`, `<` and `>`.

`transcript_import` and `transcription_start` take `mediaPath`, the file as `media_list` names it, and `sourceFile`, the timeline whose clips play it (`index.html` by default). A file has one script per timeline, and a clip that plays it through a link plays its words: importing it again replaces the words, keeps the transcript's id, and makes its captions follow, clearing their word corrections and transforms. The reply's `replaced` and `captionCorrectionsCleared` say whether that happened and how many words lost a correction.

`subtitles_import` takes the file as `transcript_import` does, with `format` and the file's `text`. Cue times are seconds into the media file. Each cue's words share its time in proportion to their length, so Script cuts and karaoke work word by word, approximately. Styling tags, voice spans and override blocks are dropped and entities decoded. A file is refused, with the line at fault, when a time is malformed or past 24 hours, a cue ends before it starts, an SRT cue has no number, a WebVTT file lacks its `WEBVTT` header, a cue holds over 2,000 characters, or the file is over 2 MB or 20,000 cues.

`transcript_edit` with `action: "tighten"` and `leave` (0.05 to 2 seconds) shortens every pause longer than `leave` between two neighbouring placed words to `leave`, within a frame, as one ripple delete and one undo step labelled with the count and the length, such as "Tighten 12 pauses to 0.25 s". With `wordIds` it tightens only the pauses between two of those words, so a word left out keeps the pauses either side of it; without them, the whole script. Two words with another word playing between them, as when a sentence was moved there, have no pause. The reply gives `tightened` and `removedSeconds`. Tightening again changes nothing.

`transcripts_list` reads a transcript's words in timeline seconds. Pass `transcriptId` for one transcript and `from`/`to` for a stretch of the timeline; a cut word sits where restoring it would put it, after the kept word before it. `detail: "words"` lists each word with its id, text, source `start` and `end`, `cut`, and `timelineStart`/`timelineEnd` (null when cut). `detail: "lines"` gives one line per subtitle cue or sentence, breaking early where the timeline plays a word before the one ahead of it, so each line reads forward, such as `12.40-15.10 cue-5-1..cue-5-7 So [um] we keep going`: its timeline span (`cut` when every word is), its first and last word ids in transcript order, and its words, cut ones in brackets. The default, `auto`, lists words while they stay under 64 KB, about 400 words, and gives lines past that, so a 25-minute take reads as lines first, and a stretch of it as words for the ids to cut. Every transcript carries `wordCount`, `cutCount` and `duration`. A composition whose timeline can't be read leaves its transcripts out, and `unreadable` lists it with the editor's reason. `transcript_import`, `subtitles_import` and `transcript_edit` reply with those counts and the duration, not the words; `transcript_edit` adds the timeline `revision` to pass to `timeline_edit`, and `removed`, each stretch a cut took in timeline seconds as the timeline was before it, with `also: true` on one where the script doesn't show those words, such as a cold open's copy.

## Variables

HyperFrames compositions declare variables in `data-composition-variables` on `<html>` (or a `<template>` file's composition root) and bind them with `data-var-text`, `data-var-src` and `var(--id)` in CSS. Cutroom reads and writes that same declaration and hands overrides to HyperFrames exactly as `hyperframes render --variables` does, so a value previews and exports the same way it renders from the CLI.

Each tool takes `projectId` and `composition` (the root, `index.html`, when omitted).

- `variables_instance_read` takes the parent timeline's `composition` and a mounted scene's `clipId`. It returns the scene's declarations, `values` saved on that clip, and a `version` for concurrent edits.
- `variables_instance_set` takes the same target and a variable `id` and `value`. Pass `null` to inherit the scene default again. Image paths are project-root-relative. Pass the read's `version` as `expectedVersion` for a guarded save. Each change writes one history step and is included in renders of the parent.
- `variables_list` returns `declarations` (HyperFrames' own `id`, `type`, `label`, `default`, and `min`, `max`, `maxLength` or `options` where declared) and `preview`, the overrides the editor's viewer shows now.
- `variables_preview` replaces that whole override set with `values`, an object by variable id. Nothing is written to the source or history, and every open editor's viewer reloads the composition with them. `{}` returns to the defaults. Overrides live in the server's memory until it stops; `timeline_view` still renders the defaults.
- `variables_set_default` writes `value` as the declaration's `default`, as one undo step, rewriting only that attribute, and clears its prior preview override. A newer preview from another client stays in place. The save validates the value against the declaration it will write.
- `variables_declare` adds `variable` (`id`, `type`, `label`, `default`, and the type's options) as one undo step. With `bind: { clipId, to }` it also binds the clip's element in the same step: `"text"` sets `data-var-text`, so the variable becomes its words, and `"color"` sets its inline `color: var(--id)`. `"image"` sets `data-var-src` on an image clip. Bindings require a unique authored id on an unlocked track. Text bindings apply to ordinary text elements, and words need one plain line. Give the variable the value the element shows now as its default, so the picture does not change until a value is set.
- `variables_bind` takes `id` and `bind: { clipId, to }` to reuse a declaration in the named `composition` in one undo step. Bind a string variable to words, a color variable to an explicit inline text colour, or an image variable to a single-source image clip. Edit existing word bindings, titles, multiline or nested text, and responsive images in Source. External templates use their own declarations.

Values are untrusted and checked against their declaration before anything previews, renders or is written: strings up to the declaration's `maxLength` and never past 2000 characters, finite numbers inside `min` and `max`, colours as hex only (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), booleans, and enum values from `options`. Undeclared ids are refused. For an image default or override, pass the path to an image in the project, relative to the composition file. Percent-encode characters such as `#` and `?` in filenames. Saving the path as the default preserves an authored image object's other fields. Font variables remain editable in Source. Variable ids are letters, digits, `-` and `_`, so `--id` is always a plain CSS custom property. A value never becomes markup: HyperFrames sets bound words as text, and its CSS binding strips `;{}<>`; the default write escapes the attribute it rewrites.

## Review queue

Each message from Cutroom's agent panel includes a digest of unfinished notes and the project ID. Reconcile the message with that queue before working: withdraw what it cancels, with a reason. For a replacement, add the new request with `review_add`, then withdraw the old note with `replacedBy`. Each Cutroom conversation's native agent reaches these tools through a bridge carrying that conversation's own token (for Codex, set per thread), so the server credits its actions to the running message and stamps withdrawals with it. A token only works on its own project while its run is active; any other use is refused with 409. Every other client, including this server's `/mcp` endpoint and the stdio bridge from Settings, is recorded as an outside agent.

Claim a note before working on it, then complete it with a short note or block it with a question. Claim and complete also accept new notes, so an outside client can work them directly. To claim a blocked note answered in chat, pass the answer; it is saved on the note. `review_complete` reads the latest existing history entry unless you pass a `revision`. It never initializes history; without existing history it records no revision. Claim, complete, block, and release only write `.cutroom/review.json`. A claim lasts for the current Cutroom run, or for the server's lifetime when made by an outside client; unfinished notes then return to the queue. An outside client may also accept, send back, answer, restore, and release notes, and each of those is recorded as an outside agent. Cutroom's own agent may release its claim but cannot accept, send back, answer, or restore its own work. Once sent, a note cannot be edited with `annotation_update` or removed with `annotation_remove`; withdraw it instead. If `history_undo` or `history_redo` removes or changes a sent note's content, the request becomes withdrawn and is credited to you.

MCP mutations use the same server commands as the interface. Edits to project files and note content appear in its undo history; review status lives outside it. File watchers update the visible preview and the Review panel.

`review_reorder` takes `noteId` and `beforeId`. Set `beforeId` to another unfinished note or `null` for the end. This changes the saved order used by Review, note numbers, and the next agent digest. Only outside clients can reorder; Cutroom's own agent cannot.

An outside client can call `review_accept_all` with `projectId` and an optional project-relative `composition` path. Omit `composition` to accept pending agent edits across the project, as **Accept all agent changes** does in Review. The response is `{ accepted }`, the number of pending clip or composition changes accepted in one operation. Note statuses stay as they were. Undo and redo still apply to the original edits. Cutroom's own agent cannot run this tool.

Pass `noteId` to `source_write`, `timeline_edit`, `clip_versions_set`, `clip_version_show`, `clip_version_keep`, `transcript_edit`, or `captions_edit` when the run has several claimed notes. It must name a note claimed by that run. With one claimed note it is automatic; ambiguous edits are refused before writing, so accepting one note never accepts another note's clips.

## Export

`export_frame` takes `projectId`, a zero-based integer `frame`, and optional `composition` (defaults to `index.html`). It saves a full-size PNG of the saved composition and its declared defaults in `.cutroom/renders`. It uses the same capture as Save Frame in the editor and returns the absolute `path` and `filename`. The filename includes the requested frame's timecode, with a suffix when that name is taken.

`export_start` takes `projectId` and optional `composition`, `range`, `format`, `quality`, `size`, `fps`, `gpu`, `maxBitrate`, `variables`, `filename`, and `directory`. It uses the editor's render route and job registry over both the stdio bridge and HTTP `/mcp`. The bridge sends the local Origin header; clients do not need to call the render route themselves.

- Omit `composition` to render the root, `index.html`. Name a sub-composition, such as `compositions/intro.html`, to render it alone: its own length, marks, size and rate, with the default name followed by the scene's file name (`Launch intro.mp4`). A scene in a folder renders with frame capture. Another timeline at the project root, such as a duplicate, exports as `index.html` does, drawing plain footage straight from its sources.
- Omit `range` to use In to Out when both marks exist, otherwise the whole timeline. `"marks"` requires both marks, `"timeline"` exports everything, and `{ "start": 30, "end": 90 }` exports those half-open project frames. Out is exclusive, as in `timeline_read`.
- `format` is `"mp4"` (H.264 and AAC, the default), `"mov"` (ProRes 4444 with alpha and AAC), `"webm"` (VP9 with alpha and Opus) or `"gif"` (no sound, on-or-off transparency, 30 fps at most). MOV, WebM and GIF are transparent wherever the composition draws nothing, the page background included; for an overlay, hide or remove a full-frame background clip first. `{ "format": "mov" }` exports a title with transparency for compositing over footage.
- `quality` is `"draft"`, `"standard"`, or `"high"`, with Standard as the default, using the dialog's producer presets. It applies to MP4 and WebM.
- `size` is `"project"` (the default), `"1080p"` or `"4k"`, in the composition's orientation. The page is drawn at that size, so a 4K export of a 1080p project has sharp text. A size that isn't the composition's shape, or that would grow it by a fraction, is refused with the reason.
- `fps` is 24, 25, 30 or 60; the composition's own rational rate when omitted. A range keeps its times: `status.range` is in the export's frames, the ones whose times fall inside it, and a range holding no frame at that rate is refused.
- `gifLoop` sets the GIF loop count as a whole number from 0 to 65535. Omit it or use 0 to loop forever.
- `variables` overrides the exported composition's variables by id, as `hyperframes render --variables` does, under the [same checks](#variables) as `variables_preview`. Values equal to a default are dropped. The viewer's preview overrides are not applied unless you pass them here (`variables_list` returns them). An export with overrides renders with frame capture.
- `gpu` defaults to true: an MP4 drawn wholly from its sources encodes with NVENC when the server's probe finds it working. `false` keeps it on libx264.
- `maxBitrate` caps an MP4's picture at that many Mbps, on top of `quality`, with a two-second buffer, as the dialog's Bitrate limit does. Omit it for no cap. Other formats refuse it.
- Omit `directory` to create the project's `.cutroom/renders` folder on demand. A chosen directory must be an absolute existing folder, under the same path validation as the dialog. App-state folders cannot be redirected through symlinks.
- Omit `filename` to choose the next free project name, then a suffix from 2, in the chosen folder. An explicit filename must end in the format's extension (`.mp4`, `.mov`, `.webm` or `.gif`) and cannot contain folders. An explicit filename that already exists in the folder is refused before the export starts, with the taken path and the next free name. Names are suggestions until publication. A destination taken during rendering fails without replacing it.

`{ "format": "resolve" }` exports the whole timeline only. Pass `"range": "timeline"` if both In and Out are marked. `"range": "marks"` and explicit frame ranges are refused before a job starts.

The export writes a new folder for DaVinci Resolve in `directory` or `.cutroom/renders`, named `filename` when given and otherwise after the project (`<name> Resolve`), with a number added when the name is taken, and immediately returns a `jobId`. Poll `export_status` for `status`, `stage` and `progress`. When complete, `outputPath` is the folder and `result` includes the `timeline`, `markers`, `summary` and `gradeScript` paths and `notes`. If the job fails, `error` gives the reason. `gradeScript` is null when no linked clip has a grade. The folder holds FCPXML 1.11 linked to the original media where it is, `<name> markers.edl` when there are markers, transparent `Layers/V<n>.mov` files for tracks holding titles, scenes, captions and other HTML elements, and a separate MOV for each adjustment grade, blur or highlight with its lower tracks. The editor shows each layer render while the package job reports progress across the layers. The folder also holds `Summary.txt`, which says how to import both and lists, one sentence each, what Resolve won't show as Cutroom does. `copyMedia: true` copies the media into a `Media` folder beside it and links the copies. A `filename` with a slash, or a dot at its start or end, is refused. Only files inside the project are linked; an offline file, or one that resolves outside the project, is left out and named in the notes. `variables` apply to the layers and choose which file an image variable shows. An export already running, or offline media when layers need rendering, refuses it as it refuses any export. Graded clips share one 65-point `.cube` per distinct grade in `LUTs/Cutroom Grades/`. Paste the Py3 command in `Summary.txt` to install the LUTs and import the timeline with a grade on each clip. If Resolve’s default LUT folder is read-only, use a writable location registered in Resolve’s preferences.

Resolve timeline export carries constant speed. It names the clip and stops when linked source media has an authored `rate` automation lane or when source timestamps reveal a variable frame rate that Resolve cannot preserve. A synchronous export returns HTTP 422. An MCP export reports the reason on the failed job. Choose `mp4` or `mov` to render with Cutroom’s timing.

Only one export can run at a time across all projects, whether started in the editor or over MCP. A second start is refused with the running export's project, filename, and job ID. Wait for it to finish, or use `export_cancel` with that job ID and wait for cleanup before starting another export.

For MP4, MOV, WebM and GIF, the start response includes `jobId` and `outputPath`. `export_status` takes `jobId`, or `projectId` alone for that project's latest export, and returns `status`, `stage`, `stageProgress`, `progress` from 0 to 100, `estimate`, `outputPath`, `sizeBytes`, `error`, `format`, `size` (the rendered frame), `fps`, `range` (in the export's frames at `fps`), `encoder` once an export drawn from its sources finishes, `gpuFailure` with NVENC's reason when it failed and libx264 encoded the export instead, and timing/preset details. `estimate` is either null or `{ milliseconds, stage }` for the current stage, using the dialog's measured frame-rate estimator. Preparation, assembly, retries, and stalled progress do not claim an estimate. `sizeBytes` is available once published; `error` names the stage that failed and gives a next step. Browser diagnostics and stack traces stay in the server log. Cleanup errors still appear after the render error. An export whose browsers make no startup progress for 150 seconds fails with that cause. Completed, failed, and cancelled jobs remain queryable for five minutes after cleanup, while the server remains running.

`export_cancel` takes `jobId` and waits for the worker and its browsers to exit and for partial-output cleanup before returning `cancelled`. An unresponsive worker is stopped after two seconds. Cleanup failure returns an error and leaves the job `failed`. Cancellation after publication keeps the completed file. A native Cutroom agent can start and cancel jobs only for its active run's project. `export_status` is read-only. Start and cancel require separate native approval, including when **Always allow Cutroom edits** is enabled, because exports create output files beyond editable project source.

`export_list` takes `projectId` and returns the project's finished renders, newest first: each `path`, `format`, `sizeBytes` and `modifiedAt` (milliseconds). It lists every export in `.cutroom/renders` and the ones saved to other folders, which Cutroom records in `.cutroom/renders.json` when it publishes them, while the file is still the one it wrote. A new timeline package is one entry with `format: "resolve"`, its folder as `path`, and the total size of its files as `sizeBytes`. Its layers are not listed separately. Agents can't delete renders. The owner can delete individual video exports in the Export dialog or remove a package in the file manager.

Agent jobs appear in the open editor's Export indicator. The dialog follows the running job through completion or cancellation even if you switch projects or reload in another one, and `export_status` also reads jobs started in the editor. Existing progress and inline-video routes remain `/api/render/:jobId/progress` and `/view`.

For example, after `projects_list` and `timeline_read`:

```json
{ "name": "export_start", "arguments": { "projectId": "…" } }
```

Both marks select the marked range automatically. Retain the returned `jobId`, then poll until `status` is `complete`, `failed`, or `cancelled`:

```json
{ "name": "export_status", "arguments": { "jobId": "…" } }
```

A completed result includes the saved path and byte size. To export the entire timeline despite the marks, choose it explicitly:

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

To stop an active job and await cleanup:

```json
{ "name": "export_cancel", "arguments": { "jobId": "…" } }
```

Media rename integration: after the filesystem rename succeeds, call `moveSourceMarks(project, from, to)` from `src/server/projects/view.ts`, with project-relative paths. It moves the path's entry through the shared view-state write queue, including already queued saves, and removes the old key. If the source has no entry, it clears the destination entry so an unmarked replacement cannot inherit stale marks. It does not rename media or add an undo step. The media-rename operation owns the filesystem change and its history.

## Authored GSAP motion

`motion_read` takes `projectId`, `clipId`, and an HTML `composition` path, defaulting to `index.html`. One source read supplies both `version` and `animations[].id`. Retain both for `motion_update`; IDs include source positions and must never be reused with a different version. After any conflict, read again. External HTML subcompositions use the same template scope as the timeline.

When `fadeReason` is null, `motion_add_fade` takes `projectId`, `composition`, `clipId`, `expectedVersion` from that read, and `frame` on the open scene's timeline at its frame rate. The frame must be on the clip. It adds one literal opacity tween with linear easing and a duration of half a second or the time remaining on the clip. Use the original path of an external scene with one supported registered inline GSAP timeline, explicit nonnegative tween starts and delays, and no nested scenes. The clip needs a unique authored ID and no existing tween or keyed opacity. The response is a fresh snapshot and the edit takes one shared Undo step.

`motion_update` takes those same fields, `expectedVersion`, `animationId`, and one `change`:

```json
{ "kind": "property", "side": "to", "name": "x", "value": 320 }
```

Use `side: "from"` for a `from` tween's properties or a `fromTo` tween's starting properties. Timing changes are `{"kind":"position","value":0.5}` and `{"kind":"duration","value":2}` in seconds. Easing is `{"kind":"ease","value":"power2.out"}`. Only fields already authored as literals are writable. The response is a fresh snapshot. Every other source byte stays unchanged, and each update is one shared Undo step with normal actor attribution and project permission checks.

`targets` lists every element affected by the selector, so a shared selector edits all of them. Locked target tracks refuse the edit. `reason`, `notices`, and `sourceOnly` explain limits. `motion_update` accepts direct `to`, `from`, `fromTo`, and `set` calls on one top-level named timeline, plus literal standalone `gsap.set`. Use source for computed fields, helpers and loops, indirect vars, aliases, ambiguous timelines, keyframes, motion paths, standalone `gsap.to/from/fromTo`, and external JavaScript. Timing and easing edits require an existing literal.

## Authored text layers

`layer_text_list` takes `projectId`, the timed graphic's `clipId`, and its HTML `composition` path, defaulting to `index.html`. The response gives the canonical path, the exact source `version`, and each layer's authored `id`, `text`, and source-only `reason` when one applies. Nested timed elements and scene mounts belong to their own editing scope.

`layer_text_update` takes the same fields plus `layerId`, `expectedVersion`, and replacement `text`. It edits the words of one identified child on an unlocked track and returns a fresh snapshot. The update is one undo step for the editor who applied it. List again after a conflict.
