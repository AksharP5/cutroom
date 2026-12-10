# Performance checks

Run the production UI benchmark with `bun run build && bun run bench:ui`. To compare a portable release, pass `--app /path/to/release/resources/app --output artifacts/baseline.json`. `CUTROOM_BENCH_PORT` selects an unused loopback port.

The benchmark creates synthetic local media and a project with 100 clips, 10,000 transcript words, and 200 chat messages. It uses three fresh browser contexts, consumes the rendered results, and checks that all 10,000 words can be selected. Native agent discovery is stubbed; inference speed is outside this measurement.

The November 9, 2026 local comparison used Bun 1.4.4, system Chromium, the portable 0.1.0 build, and the 0.1.2 production build. Each build ran separately. Version 0.1.2 uses the shared Agent/Review/Script panel; the benchmark opens the relevant tab before each operation. These are local measurements; see [Cutroom vs HyperFrames Studio](#cutroom-vs-hyperframes-studio) for a comparison with Studio.

| Operation                                   |         0.1.0 |     0.1.2 |
| ------------------------------------------- | ------------: | --------: |
| Editor and conversation ready, median       |      1,050 ms |    824 ms |
| Initial project notebook response           | 747,317 bytes | 116 bytes |
| Saved note visible, median                  |        328 ms |    164 ms |
| 1,000 drawing events handled, median        |       55.7 ms |   17.6 ms |
| Drawing backing-store resizes               |         2,000 |         2 |
| Open 10,000-word script, median             |        487 ms |    206 ms |
| Select 10,000 words, median                 |        589 ms |    560 ms |
| Composer input to two animation frames, p95 |       31.2 ms |   31.3 ms |

The composer result does not show a reliable improvement. Browser-driver typing duration is not treated as input latency. Drawing is a synthetic burst intended to expose repeated canvas allocation, not a claim about physical pointer sampling rates.

The editor bundle contains one CodeMirror View instance instead of eight. The editor JavaScript fell from 6,176,227 to 5,110,853 bytes, and from 1,848,339 to 1,501,964 bytes with gzip. It retains the pinned upstream editor version and source-editing functionality.

The code panel loads CodeMirror only when it first opens: its editor chunk (48 KB, 16 KB with gzip) and the CodeMirror chunk (465 KB, 162 KB with gzip) are not preloaded with the editor. Until November 27, 2026 the embedded HyperFrames editor shared that CodeMirror chunk. On November 16, 2026 the panel added 0.2 KB to the app's entry script and 9 KB (3 KB with gzip) to the editor's own chunk, and the embedded editor's chunk shrank by the CodeMirror it now shares. Opening a project to a ready preview took a median 838 ms with the panel against 840 ms without (20 headed runs each, alternating builds). The first open of the panel showed the source in about 390 ms, and selecting a clip showed its element in about 110 ms.

`bun run bench:transcripts` measures transcript listing separately. Reusing one parsed source per request reduced the 100-clip, 5,000-word workload from about 154 ms to 7 ms warm. The request still reads current source files; this does not rely on a cross-request cache.

## 15-minute dialogue edit

The scale fixture is a 1080p60 edit with 1,000 clips and a 100-clip control at the same frame rate. The 15-minute timeline contains 486 linked picture and dialogue pairs, four music clips, 24 titles, punch-ins and three dissolves. A synthetic H.264 source carries its frame number along the top.

After `bun run build`, run the headed comparison on the desktop. Run each clip count once with and once without `--pipeline`, using the same `--dir` to reuse the fixtures. `--runs 3` gives three fresh browser sessions per setting.

```sh
scratch=$(mktemp -d /var/tmp/cutroom-scale.XXXXXX)
flock /tmp/cutroom-e2e.lock node scripts/bench-vs-studio.ts --editor cutroom --scale 1000 --pipeline --runs 3 --dir "$scratch" --port 4940 --out "$scratch/1000-gpu.json"
```

The benchmark reads the numbered pictures from Chromium's tab screencast. It reports the playback clock rate separately, measures how long a source picture holds at two points on the timeline, and times a ruler drag at comparable zoom. It also records the first correct pixels after ripple delete and undo near the beginning and later in the timeline and reads proportional browser memory after closing the screencast decoder tab. Screencast JPEG capture can miss swaps at 60 fps. Compare captured picture rates and holds under the same settings. When an edit's frame is missing from the screencast, the benchmark checks the parked PNG and reports its frame number separately. The timed sample stays missing.

`e2e/scale-performance.spec.ts` runs in the performance gate with GPU playback on and off. It uses two 75-second source files and checks the playback clock against 60 fps, at most 16 loaded native media elements, the numbered pictures after an early and late ripple delete, undo, redo and a ruler scrub, and [ten persisted W trims followed by ten undos and ten redos](#edit-bursts-at-1000-clips). The headless gate catches stalls and lost edits with wider timing budgets than the headed target. The playback clock is sampled inside the browser so browser-driver delay stays outside the interval. One 1.25-second window read anywhere from 43 to 72 fps on CI runners because clock corrections land at its edges, so the gate reads five 1.25-second windows in a row. The median rate must stay between 48 and 70 fps, and every window must stay above 36 fps, which a half-second stall would break.

With GPU playback on, the gate measures three ripples at each position and checks the original picture between samples. Each position has a 900 ms median budget. The pooled 80th percentile must stay below 1,300 ms, and any one ripple must show the new picture within 2,500 ms. The tighter 600 ms and 800 ms budgets failed on slow CI runners at 730 ms and 1,172 ms with no code change, so CI keeps margin and the paired local runs carry the finer comparison. Main measured 534 to 917 ms early and 389 to 1,071 ms late on CI before Fit stopped sliding clips that move less than 4 px (see Ripple near the start). Native playback uses one ripple at each position and an 8,000 ms cap. The single-ripple cap was 1,500 ms until it failed main on `34a68759` at 1,747 ms and on `a06f0eb1` at 1,522 ms. In 42 other main performance runs from December 7 to 9, 2026, all of which passed, the first of the three late ripples was the slowest sample in 29, and ran 326 to 1,267 ms; every other sample stayed between 236 and 913 ms. The first late ripple went over 1,000 ms in 3 of the 29 runs before #683 and in 4 of the 14 from #683 on, the failure included, spread out rather than starting at one commit, so it is that ripple's tail and not a regression. The cap is now 2,500 ms, above the 1,747 ms worst case. The 900 ms median and 1,300 ms 80th percentile still catch a ripple that got slower; those runs reached 892 ms and 913 ms.

Five distinct duration edits to the same saved shot measured the isolated timing response after opening each project. The request included parsing the response and checking the saved duration. The GPU playback switch uses this same server path.

| Clip count | Main `cdeeb359`, median (range) | Source timing, median (range) |
| ---------- | ------------------------------- | ----------------------------- |
| 100        | 60 ms (58 to 62)                | 6 ms (5 to 8)                 |
| 1,000      | 637 ms (609 to 655)             | 29 ms (21 to 37)              |

A CPU profile of the large preview attributed 15.8 seconds in an edit and history run to `getAnimations()`, mostly CSS duration inference. The runtime now lets both duration adapters share one document animation snapshot. Separately, the source timing check reuses the compiled layout for numeric timing changes on existing clips. A change that creates a clip, such as a W trim that splits the music bed, goes through the compiler. The compiled answer establishes a new comparison for later numeric edits in the same tab. The paused native viewer gives a slow timing response time to arrive so it can seek in the loaded document and keep its decoded media.

A root that declares no length (`data-duration="0"`, which deleting every clip leaves) takes its length from its clips. Startup then took one snapshot per media element, because discovery binds each element to the composition's length and resolved that length again for every one. On November 22, 2026, a 1,038-clip 60 fps project made with the MCP tools took 1,032 snapshots and about 2.1 s of a 2.9 s document load, before the first frame. That load sits in front of the editor's viewer, Home's poster and `timeline_view`. Discovery now resolves the length once per pass: 29 snapshots and 63 ms. On the same project, headless Chromium with hardware GL, a cold Home poster went from 3.4 to 5.1 s to 1.1 s, and opening the editor to a ready preview from 5.0 to 6.3 s to 2.5 to 2.7 s. `e2e/preview-startup.spec.ts` counts the snapshots on a 400-cut root.

Compiled timing indexes the compiler's short IDs referenced in the document. On the 1,000-clip camera fixture, building the same timing snapshot from compiled markup dropped from 93 ms to 23 ms over 20 warmed samples per build. This measures the snapshot calculation in isolation, excluding compilation, network time and drawing.

## Script cuts on a long take

A Script cut shows the word struck through when the cut request answers. The panel takes the script from the cut's reply. Before, it waited for the refresh the edit starts, whose `/transcripts` request queues behind the timeline, history and preview reloads of the same edit.

Measured on December 9, 2026 on lane D's synthetic 25-minute take: 3,223 words, 460 single words cut beforehand, 922 clips. Headless Chromium, server at nice 5, load 3.4 to 4.2, from pointerdown on Cut or Restore to the word's class changing. Three words per run, interleaved, two rounds each:

| Action  | Waiting for the refresh |      From the reply |
| ------- | ----------------------: | ------------------: |
| Cut     |     660 ms (629 to 704) | 277 ms (263 to 326) |
| Restore |     431 ms (412 to 484) | 234 ms (226 to 247) |

The rest is the cut request itself.

A tighten makes one cut per pause it shortens, so its cost grows with the pauses rather than staying near a single cut's. Tightening every pause on the same 25-minute take to 0.25 s, 537 pauses in one edit and one undo step, takes 164 to 220 ms (median of 11, three rounds, quiet-edge levels ready, no browser), about 0.35 ms a pause. A 156-range Script cut takes 83 to 121 ms on the same machine. Most of the time is splitting and re-windowing each cut piece and rebuilding the composition for the roughly 1,000 clips the edit leaves.

## Script cuts with captions

A Script cut or restore used to re-read the timeline and parse, lay out and rewrite the whole captions file after the edit, which on a 25-minute take cost about three times the cut itself. The captions now follow inside the edit's own save, from the timeline it already parsed, and the file Cutroom last wrote is kept parsed by content version, so only the layout (about 10 ms for 3,312 words) and the file write remain.

Measured on December 10, 2026 on a synthetic 25-minute take: 480 linked picture and sound pieces, B-roll, titles and a music bed, a 3,312-word transcript and karaoke captions, 1,007 clips. `POST /transcripts/:id/cuts` for one word, median of 11, cut then restore, with and without captions interleaved, two rounds each, branch and `main` alternating:

| Action  | `main`, captions |  Now, captions |   No captions |
| ------- | ---------------: | -------------: | ------------: |
| Cut     |   681 and 768 ms | 176 and 243 ms | 172 to 254 ms |
| Restore |   684 and 778 ms | 193 and 254 ms | 152 to 235 ms |

A ripple delete on the timeline now lays the captions out too, which adds about 25 ms to it.

A paused ripple on a captioned timeline used to reload the whole preview: the captions file changes with it, and the captions scene was part of the document's structure. The preview now writes the clips' new timing and swaps only the captions scene in place, so the caption and the picture change in the same update. The server still compiles the document to read the new scene, which is most of what remains.

Measured on December 10, 2026 on the same 25-minute take with karaoke captions, 1,007 clips, from the ripple's request to the viewer's ready mark, ripples 2 to 6 of two rounds each, branch and `main` alternating (the first ripple after a load reloads on both, without captions too):

|                      |      `main` |         Now |
| -------------------- | ----------: | ----------: |
| Ripple, median of 10 |      5.84 s |      3.99 s |
| Range                | 5.11–6.73 s | 3.27–4.84 s |
| Preview reloads      |    10 of 10 |     0 of 10 |

## Export from long recordings

The fixture stands in for an OBS recording: a 30-minute 1080p60 HEVC take in Matroska, 1 ms timestamps, B-frames, a 2 s GOP, a frame number burned into an 18-bit stripe along the top, and gated noise for sound. One timeline cuts it into 55 pieces (125 clips with b-roll, titles, a cutout and music), another into 528 (1,078 clips). An export's pictures are read back from the stripe and its sound is compared with the take's.

FFmpeg seeks 3/23 s early in a stream with B-frames unless its container seeks by presentation time, so a Matroska seek to a keyframe landed a whole GOP early. Pictures were chosen by decode count from the landing point, so every part failed verification and was decoded again from the first frame of the take. Pictures are now kept by their decoded timestamp, the seek asks for a time just past the keyframe, and a retry starts two keyframes earlier. A range export also no longer waits for or makes cutouts of clips outside it.

Measured on November 23, 2026, with NVENC (Standard is `p5`, CQ 23). Every exported picture matched its stripe, and speech onsets were within 8 samples of the take on both sides: the take's own millisecond timestamps.

| Plain-cut export                     | main `eb4f5750` | Now     | FFmpeg alone, same encoder |
| ------------------------------------ | --------------- | ------- | -------------------------- |
| 2 min at 8:00, 125 clips             | 329 s, 415 s    | 24–27 s | 20.9 s                     |
| 110 s at 21:00, 27 min into the take | 743 s           | 22.9 s  | not run                    |
| 2 min at 8:00, 1,078 clips           | 734 s           | 25.3 s  | not run                    |

The remaining time is NVENC at `p5`: four parts encode at about 340 frames a second together, as one FFmpeg does. `p4` encodes twice as fast; the Standard tier keeps `p5` for its quality.

## Cutroom vs HyperFrames Studio

On November 16, 2026 the same project was opened and edited in Cutroom (main `c3db508`, default settings, so the footage pipeline was off) and in HyperFrames Studio 0.9.26, run from this repository's `node_modules` with `hyperframes preview --no-open`. `node scripts/bench-vs-studio.ts` does both: it makes the project, starts the editor's own server on a private port, and drives one headed Chromium 155 window (X11, 1720x1050, muted) through every operation below. Three runs per editor, each with a fresh server, project copy and browser, unthrottled and with CPU throttled 4x (the editor page and, in Cutroom, its out-of-process preview). The machine was shared: load average about 10 to 13 from other work during the runs. The play rows were measured again the same day on main `4f506ed`, three runs per column, measured as described under 1x playback below.

The project is a five-minute 1080p30 edit with 123 clips: 100 three-second cuts from one two-minute 8 Mbit/s H.264 source with a one-second GOP, a music bed, 20 text titles, and a GSAP sub-composition placed twice. Every source frame carries its number in sixteen blocks along the top. A CDP screencast records every composited frame of the tab and each picture is read back by that number, so "to picture" means the viewer showed the expected source frame. Edits run on shots 22, 23, 24, 27 and 28, which nothing else overlaps; a ripple delete must show the next shot's frame at the same playhead, and undo the original frame again.

### Where Cutroom loses

1. **Opening to the first picture.** 687 ms against Studio's 520 ms when reopening (median of six), 1,058 ms against 712 ms on the first open after the server starts (median of three). The editor asks for its preview about 470 ms after navigation, together with its first timeline read, so the preview cannot start loading until the editor has loaded and mounted (`src/client/edit/Viewer.tsx:391`), and the first compile of the preview document took 352 ms on the server (28 ms warm, against 2 to 5 ms for Studio's). The viewer then checks the runtime's readiness every 50 ms (`src/client/edit/Viewer.tsx:609-614`). Cutroom shows the whole timeline 440 ms sooner than Studio (902 ms against 1,345 ms), so it is the picture that comes late, not the editor.
2. **Ripple delete to picture is no faster than Studio's.** 603 ms against 632 ms unthrottled, although Cutroom's timeline shows the edit in 18 ms. Any authored `<script>` makes a composition ineligible for in-place preview updates (`src/server/hyperframes/previewTimingPolicy.ts:61-65`), and HyperFrames projects register their timelines in one (Studio's linter reports a composition without `window.__timelines` as an error), so every edit here loads a new preview document. The viewer's `data-preview-timing-ready` stayed unset and the live frame's document changed on the edit. Throttled 4x, Cutroom is four times faster than Studio here (691 ms against 2,761 ms).

**1x playback is even in both.** An earlier version of this comparison counted 55 late pictures per ten seconds in Cutroom against 4 in Studio. It timed each picture by a `requestVideoFrameCallback` in the preview, and that callback runs on the preview's main thread at the first animation frame after the compositor has put the picture up, so it can land a display frame early or late while the picture itself does not. A Chrome trace of the same ten seconds showed the preview's video compositor putting up a new picture every second display frame 308 times of 315 in both editors, with the same three longer holds; only the callbacks wandered, 47 times in Cutroom's out-of-process preview and 9 in Studio's. The main threads were not short of time either: during play Cutroom's preview process ran 106 ms of main-thread work a second and its editor 166 ms, against 338 ms for Studio's single process. The play rows below now read the frame number from every composited frame of the tab, as the drags do. The longest holds in both editors are at cuts and at the keyframe one second into shot 23 (frame 990), where both hold a picture about 100 ms. At the cut from shot 22 to 23 Cutroom holds the old shot's last picture 120 to 133 ms and then plays the new shot from its first frame, where Studio holds twice for 66 and 86 ms and skips a frame of each shot. What causes these holds was not measured here.

### Results

Median / p95 pooled over three runs; a single value is the median of the three runs. Edit rows have 15 samples each, drags 9, opens 6 (or 3 for the first open). Opening ran before throttling, so it has no 4x column.

| Operation                                    |     Cutroom 1x |        Studio 1x |   Cutroom 4x |        Studio 4x |
| -------------------------------------------- | -------------: | ---------------: | -----------: | ---------------: |
| First open to frame 0 shown, per run         | 1,049-1,079 ms |       691-713 ms |            - |                - |
| Reopen to frame 0 shown                      |   687 / 701 ms |     520 / 533 ms |            - |                - |
| Reopen to all 100 shots on the timeline      |   902 / 904 ms | 1,345 / 1,358 ms |            - |                - |
| Ruler drag, 3 s: new pictures per second     |        14 / 19 |        4.6 / 6.0 |    3.6 / 4.0 |      0.33 / 0.33 |
| Ruler drag: gap between new pictures, p95    |          98 ms |           501 ms |       511 ms |         3,057 ms |
| 1x play, 10 s: pictures per second           |             30 |               29 |           30 |               29 |
| 1x play: dropped of 300                      |              3 |                6 |            5 |               12 |
| 1x play: gaps over 42 ms                     |             55 |                4 |           22 |               52 |
| 1x play: picture gap p95                     |          50 ms |            33 ms |        50 ms |            50 ms |
| Ctrl+wheel zoom, 16 steps: frame p95         |     20 / 20 ms |     122 / 240 ms |   45 / 48 ms |     200 / 201 ms |
| Ctrl+wheel zoom: frames over 25 ms           |              1 |                7 |           20 |               15 |
| Razor at the playhead, key to timeline       |      6 / 15 ms |     590 / 793 ms |   47 / 77 ms | 2,181 / 2,627 ms |
| Undo of the razor, key to timeline           |     54 / 74 ms |     575 / 840 ms | 111 / 221 ms | 2,511 / 3,131 ms |
| Ripple delete, key to timeline               |     18 / 21 ms |      91 / 120 ms |  83 / 120 ms |     424 / 493 ms |
| Ripple delete, key to picture                |   603 / 617 ms |     632 / 667 ms | 691 / 795 ms | 2,761 / 2,930 ms |
| Undo, key to timeline                        |     48 / 55 ms |     556 / 584 ms | 114 / 183 ms | 2,568 / 3,322 ms |
| Undo, key to picture                         |   361 / 450 ms |     578 / 612 ms | 538 / 711 ms | 2,627 / 3,390 ms |
| Trim drag, 40 moves: editor frame p95        |     19 / 20 ms |       21 / 24 ms |   28 / 33 ms |      53 / 109 ms |
| Trim drag: edge pictures shown in the viewer |             21 |               11 |           25 |                6 |
| Move drag, 40 moves: editor frame p95        |     19 / 19 ms |       18 / 19 ms |   24 / 30 ms |      38 / 100 ms |
| Agent writes the file, to picture            |   493 / 504 ms |     566 / 663 ms | 563 / 802 ms | 2,219 / 2,710 ms |
| Undo of that write, to picture               |   381 / 412 ms |     499 / 628 ms | 502 / 738 ms | 1,906 / 2,461 ms |
| Agent edits over MCP, call to picture        |   590 / 614 ms |     no such tool | 730 / 973 ms |     no such tool |
| Browser memory after the session (PSS)       |       1,402 MB |         2,629 MB |     1,250 MB |         3,013 MB |
| Server memory after the session (PSS)        |         408 MB |           533 MB |       346 MB |           517 MB |

What each row does, in both editors:

- **Open**: navigation to the first screencast frame showing source frame 0, and to the timeline listing all 100 shots. Three navigations per run in one browser; the first of the first run follows a fresh server.
- **Ruler drag**: from shot 10 to shot 40 at Fit, a pointer move about every 16 ms for three seconds. The gap row includes the wait from the drag's start to its first picture.
- **Play**: a ruler click into shot 22, Space, then ten seconds of the tab's composited frames, read by number. A gap between new pictures is rounded to whole display frames, since the capture times jitter by a few milliseconds (28 to 37 ms for a picture held two frames at 60 Hz). The editor's frames are its page's animation frames over the same time.
- **Zoom**: Ctrl+wheel over the timeline, one step a displayed frame, timed by the editor page's animation frames.
- **Razor**: click the shot, then Cutroom's E (razor at the playhead) or Studio's S (split the selected clip). Timed from the key to the frame after the timeline shows one more clip. The picture does not change.
- **Ripple delete**: click the shot, then Delete. Studio's ripple is on by default and closes the gap on its main track; Cutroom also ripples the music, as Resolve does with auto-select tracks on.
- **Trim and move drags**: zoomed until the clip is 160 px wide, 40 pointer moves at about 60 Hz: shot 30's end 60 px left, title 6 by 80 px. Each was checked to have applied and to undo. Both editors show the trim's edge frame in the viewer while dragging; Cutroom shows about twice as many.
- **Agent edit**: Studio's agent tools (WebMCP: select, inspect, seek, set style or text, transform, animate) have no timing edit, so its agent edits the file. Both editors were timed from writing a ripple-deleted `index.html` to the picture; Cutroom also from a `timeline_edit` remove-with-ripple call, after a `timeline_read` that is not timed.
- **Memory**: proportional set size of the browser's process tree and of the server's, after the session. Playwright keeps response bodies for its Network domain, which overstates the browser's figure for both editors (see Footage pipeline, Memory). Studio's server includes the headless Chrome it starts for thumbnails.

Run it with `bun run build`, then `node scripts/bench-vs-studio.ts --editor cutroom|studio --throttle 1|4 --runs 3 --out <file>`, and `--summary <files>` for the medians. It runs under Node because Playwright's library loses its browser under Bun, takes about four minutes a run, and is not run in CI. The project, about 125 MB, goes in `~/.cache/cutroom-vs-studio-bench` unless `--dir` says otherwise.

### Graded footage

`--grade` puts one light grade (warmer, a little more contrast, an S-curve) on all 100 shots, as `data-color-grading`. On November 18, 2026, one run each at 1x on the colour grading branch, with other tests running on the same machine:

| Operation                            | Ungraded | Every shot graded |
| ------------------------------------ | -------: | ----------------: |
| Ruler drag: new pictures per second  |     15.6 |              10.9 |
| Ruler drag: gap between pictures p95 |    84 ms |            114 ms |
| 1x play: pictures per second         |     29.4 |              29.3 |
| 1x play: gaps over 42 ms             |        7 |                38 |
| 1x play: picture gap p95             |    33 ms |             50 ms |
| Reopen to frame 0 shown              |   750 ms |            899 ms |
| Ripple delete, key to picture        |   609 ms |            649 ms |
| Browser memory after the session     | 1,409 MB |          1,507 MB |

HyperFrames' runtime draws a graded video through one shared WebGL context and copies the result into a canvas beside the clip, every displayed frame while it plays. These figures predate the 3D LUT compositor and the runtime's removal of redundant playback redraws. Use `--footage-only --grade --slider` to measure scrubbing, playback and slider response without running the edit suite. Add `--pipeline` to try GPU footage playback on the same authored project. `--pipeline-compatible` still makes the older control fixture. Use `--ripple-only` to measure scrub, playback, ripple delete and undo in one session.

### GPU footage playback on the authored project

The original 100-cut project used HyperFrames even with GPU footage playback enabled. Its empty root GSAP timeline stopped classification first. With that removed, the head's project-local GSAP path stopped it. With the library moved to Cutroom's usual path, the standard `clip` class still disqualified all 100 videos. The pipeline now draws those videos under the original titles and both placements of the scene. The bench project needs no markup changes.

Headed Chromium, 1720 × 1050, `--editor cutroom --grade --ripple-only --runs 1` with the original project and the setting off or `--pipeline`. CPU throttling applied to the editor and the preview. Playback stayed at normal speed.

| CPU | GPU setting | Scrub pictures/s | Scrub gap p95 | Playback pictures/s | Long playback holds in 10 s | Ripple / undo to picture, median | Browser PSS |
| --- | ----------- | ---------------: | ------------: | ------------------: | --------------------------: | -------------------------------: | ----------: |
| 1×  | Off         |              9.6 |        146 ms |                29.2 |                          11 |                     784 / 584 ms |   1,383 MiB |
| 1×  | On          |             21.9 |         58 ms |                29.1 |                          16 |                       86 / 75 ms |   1,639 MiB |
| 4×  | Off         |              5.0 |        288 ms |                15.9 |                         133 |    No validated seek before edit |   1,155 MiB |
| 4×  | On          |             12.8 |        146 ms |                28.2 |                          26 |                     350 / 163 ms |   1,527 MiB |

At 4× with the setting off, an earlier run measured 27.6 pictures/s and 97 long holds. It also lost a pre-edit picture check. Treat the playback spread as run-to-run variation. The 4× off memory sample covers the session without the five ripple edits, so it is a weaker comparison.

A local check used a stream copy of an OBS 1080p60 HEVC recording on a millisecond clock. The timeline had eight graded cuts, alternate static zooms, a title and two animated scene placements. The pipeline owned the footage after the editing proxy was ready. On a mostly static screen recording, the headed screencast saw 2.3 → 3.6 visibly changed pictures/s while dragging and 1,119 → 1,040 MiB browser PSS at 1×. At 4× it saw 2.6 → 3.0 changed pictures/s and 1,038 → 1,030 MiB. Playback had too little picture motion to estimate dropped frames from those captures. Those counts describe visible changes in the recording.

#### Readiness follow-up

Rechecked November 18, 2026 on Chromium 155, headed at 1720 × 1050. Each row is one `--grade --ripple-only --runs 1` session per revision, from `6e3b754b` to the colour and playback changes. Both revisions used the same screencast reader, calibrated to Chromium's reported capture width. All five ripple and undo samples matched their expected source frames in each run. Playback ran at normal speed at both CPU settings.

| CPU, GPU setting | Scrub pictures/s | Long holds in 10 s | Ripple / undo to picture, median ms | Browser PSS, MiB | PSS after closing screenshot-reading tab, MiB |
| ---------------- | ---------------: | -----------------: | ----------------------------------: | ---------------: | --------------------------------------------: |
| 1×, off          |      14.6 → 11.2 |            16 → 48 |               841 / 569 → 816 / 582 |    1,464 → 1,474 |                                     — → 1,087 |
| 1×, on           |      26.9 → 29.4 |              3 → 4 |                   79 / 76 → 72 / 75 |    1,640 → 1,686 |                                 1,293 → 1,236 |
| 4×, off          |        4.3 → 4.0 |           92 → 102 |               883 / 737 → 884 / 815 |    1,446 → 1,444 |                                 1,109 → 1,103 |
| 4×, on           |      12.9 → 13.2 |              8 → 4 |               343 / 157 → 268 / 163 |    1,626 → 1,694 |                                 1,299 → 1,253 |

The 1× graded control varied between 16 and 48 holds across these two runs. Three more alternating runs per build with GPU playback off, on a quiet machine (load average near 1), measured 7, 61 and 14 holds on main `2f34460f` and 62, 18 and 14 on this change, with scrub at 13.6 and 15.0 pictures a second and ripple to picture at 767 and 773 ms (medians). The off path runs no new code, and its holds vary this much between runs of the same build. Two further graded GPU runs on the playback build measured three and four holds. In ungraded footage-only sessions on the combined build, enabling GPU playback gave 6 → 3 holds at 1× and 6 → 7 at 4×.

Closing the screenshot-reading tab removed 347 to 450 MiB from the graded GPU-on readings. The remaining PSS dropped by 57 MiB at 1× and 46 MiB at 4× across the two builds with GPU playback enabled. It still sat 149 to 150 MiB above GPU-off on the combined build after the five edits. The first 1× control was sampled before the second PSS reading was added.

A ten-second headed trace of graded GPU playback showed the preview main thread sampling its clock every 16.7 ms. The editor sometimes started canvas draws 50 to 67 ms apart or skipped a timeline frame. At p95 it took 0.21 ms to get the decoded picture and another 2.35 ms to upload and draw it. The decoder queued up to 29 samples while preparing pictures. The holds occurred even when the requested picture was already decoded. The canvas now uses the preview's timestamped clock at the display refresh, with a fallback to the reported runtime state when buffering or when clock messages stop.

The footage pipeline now shares the demuxed index and up to 12 MiB of compressed data between a source's two playback decoders. The shared decoded frame cache drops from 192 to 128 MiB, including the last pictures of old sources when needed. The all-intra scrub decoder keeps four pictures and uses low-latency decoding. The grade texture cache holds up to 2.2 MiB. A native media check during the 100-cut test found three videos with metadata with the setting off and zero with it on, where all 100 video elements were parked. Chromium's decoder pools, Playwright's network buffers and the benchmark's image reader also contribute to browser PSS.

The 60 fps layered chart check selected the correct source frame in all 12 positions. Using the source matrix in preview and export cut its mean RGB error from 9.35 to 2.46 levels out of 255. The graded swatches and luma ramp measured 0.75 and 0.67 levels on average, both with a maximum error of 2. A 12-frame MP4 around the cut at 1:03 of the full authored benchmark, with the title and scene visible, averaged 2.14 levels before and after the colour fix. The largest per-channel error was 166 and the worst frame's 99th-percentile error was 24.

The composed benchmark exceeded the grading-only colour bound, and GPU playback used more browser memory after repeated edits on the graded fixture. The [desktop measurements](#desktop-playback) cover playback holds and memory in Electron. The GPU path's decoded playback track must fit the 1080p pixel budget. HDR and alpha stay in HyperFrames. Unproven root scripts, authored styles or adjustment effects can still require native compositing. A title or native clip below GPU footage uses HyperFrames for the overlap, with the pipeline resuming after it.

#### Desktop playback

The browser's screencast is unsuitable for counting Electron playback holds on this machine.
Its frame stream can drop samples while the viewer continues updating. The desktop benchmark
reads the same source frame numbers directly from the Hyprland output via Wayland screencopy.
It copies one pixel row in the viewer for each sample and retains the compositor timestamp and
decoded number. A red block distinguishes a valid frame zero from a blank picture. Hyprland
timestamps the copy after it commits to the display backend. The capture asks the compositor
for output frames even when the picture is held, so both settings run with the same readback.
The X11 runs use this capture path too, because XWayland windows appear on the same Wayland
output.

To check the reader, a Chromium app window showed 30 fps numbers with five consecutive frames
held back once a second, for six seconds. At 143.981 Hz, the compositor captured 864 samples
and read 151 pictures, including the picture at the window boundary. Chromium's screencast
captured 360 samples and read 150 pictures. Both found the six programmed holds. The longest
was 202 ms from the compositor and 201 ms from the screencast. The largest compositor sampling
gap was 10.56 ms, below the 33.33 ms period of a source frame.

**Source alignment at 1x.** A separate 30 fps test put two numbered synthetic shots on the
same scanline. It played a 24-frame dissolve, then a two-track overlap with no transition.
The Wayland reader decoded both numbers from each compositor sample. Five runs per setting
and grade used Chromium XWayland on main `64574f62`. The incoming shot and the upper track
were tested with and without a −0.5-stop grade.

With GPU footage playback on, all 1,225 readable pairs at 60 Hz showed the same timeline
frame on both shots. Playback covered all 25 positions from the start through the end of the
dissolve. Both white reference levels matched paused playback at each position. The rendered
MP4 showed the same source frames and its decoded white levels were within 7 out of 255
of the viewer's.

With GPU footage playback off, HyperFrames shows each video on its own browser surface.
The compositor can advance one surface before the other. On the 143.981 Hz display, the
graded dissolve showed different source numbers in 103 of 286 readable samples. In one
two-track overlap with no dissolve, the lag stayed at one or two frames for 1.8 seconds.
The ungraded dissolve also showed mismatches at 60 Hz. In one sample the outgoing shot
showed frame 73 while the incoming shot showed 72, although their source clocks differed
by only 0.18 ms. The exact paused frames and export agreed.

The exact-frame check also caught a ripple delete that showed the right footage and then
showed the deleted shot again. On main `3fbbcb36`, Electron Wayland, Electron XWayland and
Chromium XWayland all showed source frame 1005 after deleting shot 22, then returned to 3405
while the old preview was retained. The new plan had removed the clip's ID from the GPU list,
so the old document loaded its copy above the canvas. The bridge now keeps that clip parked
in the old document. An explicit assignment to native playback still releases the clip.

The 1080p fixture keeps the 100 graded cuts, music, titles and scenes from the earlier benchmark.
Each run opens a fresh project and browser profile, times the first frame zero after navigation,
and waits for the scrub proxy before the playback and drag samples. Playback runs for ten
seconds at 1x after a half-second lead-in. Scrub is a three-second horizontal ruler drag. The
ripple and undo samples are from shots 22, 24 and 27, timed to the expected source picture.
PSS is the browser process tree after these operations, excluding Electron's Bun server. The
4K fixture plays 30 seconds at 1x from a 3840 × 2160, 30 fps, 32 Mbit/s H.264 source with a
one-second GOP. It has 30 cuts, six titles and a music bed. With the setting enabled, the 4K
source still uses HyperFrames because it exceeds the pipeline's source-pixel budget.

On November 20, 2026, the desktop ran Electron 45.2.3 with Chromium 156.0.8078.80.
The browser control ran Chromium 155.0.8059.84. The machine had an i5-14400F, an RTX 5060
on driver 615.78.08, and Hyprland 0.56.2. Each accepted run used the same 1920 × 1080,
143.981 Hz output. The second 60 Hz monitor stayed connected. Background load varied during
the runs. Runs interrupted by a focus change or excessive capture gaps were repeated.

Each cell reads **off → on**. Values are medians. The 1080p GPU-on rows use the build with
the ripple fix (`60fe861c`), and the unchanged off path includes controls recorded before
and after it. Settings ran in both orders. Ripple and undo pool three shots per run.

| Host              | Runs per setting |  Pictures/s | Long holds / 10 s | Scrub pictures/s |  Ripple ms |   Undo ms |     Open ms | Browser PSS MiB |
| ----------------- | ---------------: | ----------: | ----------------: | ---------------: | ---------: | --------: | ----------: | --------------: |
| Electron Wayland  |                3 | 27.1 → 30.0 |          100 → 10 |       7.6 → 46.5 | 1837 → 113 | 1423 → 88 | 2969 → 1535 |      939 → 1174 |
| Electron XWayland |                3 | 29.7 → 30.0 |            33 → 5 |      16.9 → 29.9 |   965 → 90 | 708 → 134 | 1717 → 1003 |      936 → 1081 |
| Chromium XWayland |                3 | 29.9 → 30.0 |            34 → 6 |      17.3 → 29.8 |   983 → 84 |  764 → 98 |  1834 → 997 |     1065 → 1208 |
| Chromium Wayland  |                1 | 30.1 → 30.2 |           70 → 67 |      17.2 → 45.1 | 1015 → 129 |  734 → 85 | 1868 → 1025 |     1061 → 1288 |

For 4K H.264, the footage path stayed native with either setting. The Chromium rows are
one pair per display path and give a reference for the desktop runs.

| Host              | Runs per setting |  Pictures/s | Long holds / 30 s | Longest hold ms |     Open ms | Browser PSS MiB |
| ----------------- | ---------------: | ----------: | ----------------: | --------------: | ----------: | --------------: |
| Electron Wayland  |                3 | 28.8 → 29.9 |          219 → 98 |        195 → 69 | 1608 → 1189 |     3174 → 3541 |
| Electron XWayland |                3 | 29.8 → 29.8 |          38 → 102 |         77 → 83 | 1250 → 1181 |     3465 → 3540 |
| Chromium XWayland |                1 | 29.9 → 30.0 |         157 → 140 |         76 → 77 | 2134 → 2300 |     3899 → 3878 |
| Chromium Wayland  |                1 | 29.9 → 29.8 |         146 → 130 |         77 → 84 | 1186 → 1270 |     3440 → 3380 |

**Decision.** Enable GPU footage playback by default for users without a saved choice. At 1080p the corrected pipeline improved playback,
scrub, first picture, ripple and undo in both Electron modes and in the Chromium control.
The output capture measured 30.0 pictures/s in Electron Wayland with GPU playback,
replacing the earlier screencast estimate of 23.6. Browser PSS at 1080p increased by 145 MiB on Electron XWayland and
235 MiB on Electron Wayland.

The 4K XWayland playback rates were even to a tenth of a picture per second. The three
hold comparisons were 133 → 117, 31 → 37, and 38 → 102. Both settings used the same native
path, and the direction changed between runs. 4K sources still use HyperFrames under the
default. The Chromium Wayland reference also showed more 1080p holds than the XWayland
reference with either setting. Cadence varied with display path and background load. The
stale preview was the reproducible fault.

The default-on tests also caught picture selection missing GPU-drawn clips and trim,
slip and slide missing the source-edge pictures. The preview now preserves authored
opacity for picking and restores the native decoder only for the edges it needs.
In CI's 500-clip playback test, observing viewer resizes instead of reading the layout
each draw reduced forced style and layout events in the editor from 252 to 12 over
roughly 150 display frames. Both runs used GPU playback.

To run locally on Hyprland, use an unrotated display at scale 1 and leave the benchmark window
in front. The tool uses Node with TypeScript stripping, Bun, FFmpeg, a C compiler, the Wayland
client headers and `wayland-scanner`. It launches a full-screen window at the display resolution
with private data and project directories. `--electron` and `--chromium` select alternate executables if needed. The code
generator below uses the
[pinned wlr-screencopy protocol](https://github.com/swaywm/wlr-protocols/blob/b010a03648b88d143236de193bddbfea0c08bc84/unstable/wlr-screencopy-unstable-v1.xml).

```sh
bench_dir=$(mktemp -d /var/tmp/cutroom-electron.XXXXXX)
bun run build
bun scripts/desktop.ts --build-only
curl -fsSL https://raw.githubusercontent.com/swaywm/wlr-protocols/b010a03648b88d143236de193bddbfea0c08bc84/unstable/wlr-screencopy-unstable-v1.xml -o "$bench_dir/screencopy.xml"
wayland-scanner client-header "$bench_dir/screencopy.xml" "$bench_dir/screencopy.h"
wayland-scanner private-code "$bench_dir/screencopy.xml" "$bench_dir/screencopy.c"
cc -O2 -I "$bench_dir" scripts/desktop-playback/screen.c "$bench_dir/screencopy.c" -lwayland-client -o "$bench_dir/screen"
node --input-type=module -e '
  import { makeProject } from "./scripts/bench-vs-studio-project.ts";
  await makeProject(process.argv[1] + "/master-1080p", true, false, "1080p");
  await makeProject(process.argv[1] + "/master-4k", false, false, "4k");
' "$bench_dir"
flock /tmp/cutroom-e2e.lock node scripts/bench-desktop-playback.ts --dir "$bench_dir" --host chromium --setting off --validate
flock /tmp/cutroom-e2e.lock node scripts/bench-desktop-playback.ts --dir "$bench_dir" --host wayland --setting on --size 1080p
```

Use `--host x11` for Electron on XWayland, `--host chromium` for Chromium on XWayland,
and `--host chromium-wayland` for Chromium on Wayland. Use `--setting off` for the control and `--size 4k` for the sustained run. `--out` saves the JSON
summary. Run paired settings in both orders. On a 144 Hz display, a long hold is a picture
gap over 38.2 ms, half a display interval longer than the maximum five refreshes needed to
show a regular 30 fps picture. The runner counts source pictures that could fit into gaps
between capture samples. It rejects a window if more than 1 out of 300 pictures or more than
4 out of 900 could go unseen. Focus changes invalidate a run.

### 4K sources and editing proxies

Cutroom checks the original file against the 1080p pixel budget before deciding which playback path owns a clip. The check also blocks a large HEVC source when its finished editing proxy is 1920 × 1080. The preview's native path already uses that proxy.

An 8-bit 4K frame uses 11.9 MiB in the decoded cache. A third of the 128 MiB cache can hold three such frames, compared with the eight frames requested ahead of playback at 1080p. The GPU compositor copies and uploads the full-resolution planes even when the viewer is smaller. At 60 fps, each transfer moves about 712 MiB/s for one 8-bit 4K video layer.

On November 20, 2026, Electron 45.2.3 (Chromium 156) played these projects in a 1920 × 1080, 60 Hz Wayland window on Hyprland 0.56.2, with an i5-14400F and RTX 5060. Each session used a new profile and played 30 seconds of a 30-cut timeline with six titles and a music bed. Each file was a 44-second numbered synthetic source. The 4K30 and 4K60 H.264 files were 32 and 40 Mbit/s with a one-second GOP. The HEVC sources were SDR Matroska, one 4K60 Main 10 and one 1080p60 Main at 12 Mbit/s with a 4.2-second GOP and two B-frames to match the documented OBS format.

On this display, the [compositor reader](#desktop-playback) recovered all 270 pictures and all six deliberate holds from a six-second 50 fps test pattern, with every refresh sampled. Each accepted 30-second run could miss at most 0.5% of the source frames due to capture gaps. Focus changes, runs with more than two seconds of unreadable output and late changes of footage path invalidated a run. 60 fps playback began near the open frame. The 30 fps runs began at the same frame in the second shot.

For sources above the limit, the control used the current 1080p check and the candidate temporarily allowed up to 3840 × 2160 pixels. Both had GPU playback enabled in Settings. The 1080p HEVC comparison toggled the setting with the original limit in place. Both HEVC paths used a finished Cutroom H.264 editing proxy. In the warmed rows, both paths also had a finished filmstrip and scrub proxy before the editor opened. Proxy preparation is outside the first-picture measurement.

Each cell is native → GPU. Values are medians of the accepted runs. A long hold is a gap between picture changes over 41.7 ms at 30 fps or 25 ms at 60 fps on this display. End-of-window holds are tracked separately.

| Source                    | Filmstrip and scrub |  Runs |  Pictures/s | Long holds / 30 s |     Open ms | Browser PSS MiB |
| ------------------------- | ------------------- | ----: | ----------: | ----------------: | ----------: | --------------: |
| 4K30 H.264                | On demand           | 1 → 1 | 29.1 → 24.6 |          73 → 197 | 2385 → 1778 |     3592 → 1969 |
| 4K30 H.264                | Prepared            | 0 → 1 |    — → 28.1 |           — → 210 |    — → 1893 |        — → 1912 |
| 4K60 H.264                | On demand           | 1 → 1 | 57.8 → 23.8 |          35 → 149 | 1361 → 1126 |     3227 → 1932 |
| 4K60 H.264                | Prepared            | 1 → 1 |  18.7 → 8.5 |          15 → 155 | 1864 → 1298 |     2686 → 1856 |
| 4K60 HEVC, 1080p proxy    | On demand           | 1 → 0 |    55.7 → — |           104 → — |    2635 → — |        1671 → — |
| 4K60 HEVC, 1080p proxy    | Prepared            | 1 → 1 |  42.8 → 0.6 |           71 → 16 | 2964 → 1969 |      1774 → 997 |
| 1080p60 HEVC, 1080p proxy | On demand           | 2 → 2 | 26.9 → 54.8 |      37.5 → 139.5 | 3614 → 1237 |     1778 → 1044 |
| 1080p60 HEVC, 1080p proxy | Prepared            | 0 → 1 |    — → 52.1 |            — → 20 |    — → ≤893 |         — → 992 |

The warmed 4K60 H.264 pair ran at a one-minute load average of 18.9 and 19.6 on 16 logical CPUs. The native picture held for the final 16.2 seconds while the editor clock advanced. The GPU path showed fewer pictures overall. The on-demand 4K60 pair also favored native playback (load 5.8 and 12.1).

The 4K HEVC candidate drew from the finished 1920 × 1080 editing proxy. In the accepted warmed run the editor clock advanced 29.9 seconds while 17 distinct pictures reached the screen, including a 14.1-second hold. Its on-demand run was rejected after more missed capture samples than the accuracy budget permits. The native path produced 55.7 pictures/s with the editing proxy ready and 42.8 with all media prepared. Load was 13.1 native and 18.4 GPU in the warmed pair.

The 1080p HEVC fixture reached 52.1–56.8 pictures/s across three GPU runs, with a 1.75-second hold in the warmed run. The native on-demand runs showed 18.2 and 35.5 pictures/s. Their machine load was higher than in the corresponding GPU runs. The warmed native control failed the capture checks.

Oversized raw footage stayed native after these tests. Later runs checked [finished HEVC editing proxies](#hevc-playback-proxy-size) at their actual track size. The HEVC footage here was synthetic.

To reproduce, use the [desktop setup above](#desktop-playback) to build the screen helper. Give each fixture its own benchmark directory and a `screen` link to the helper. Generate a 4K fixture with the fifth argument to `makeProject` set to `"h264-30"`, `"h264-60"` or `"hevc-60"`. The HEVC fixture uses NVENC. For the 1080p HEVC comparison, copy the HEVC project and replace its `footage.mkv` with a 1920 × 1080 Main-profile version at 60 fps, encoded with `hevc_nvenc -preset p4 -g 252 -bf 2 -b:v 12M`.

Validate capture with `--fps 60 --validate` on the measurement display, then use `--size 4k --fps 60` for the sustained run. Set `--fps 30` for 30 fps footage. Use `--editing-proxy footage.mkv` for either HEVC fixture and `--warm-media` to prepare the filmstrip and scrub proxy before opening. The runner reports preparation time separately.

In a scratch checkout, compare the existing cap with a temporary 3840 × 2160 cap in `src/server/timeline/media.ts`. Start a fresh process per run to clear the file probe cache. Pass `--setting on --expect-pipeline on` for the candidate or for the eligible HD HEVC proxy. Use `--setting on` for the current 4K cap and `--setting off` for the native HD HEVC control. Restore the source guard after measuring.

## Background removal

The spec's budgets, measured on the owner's desktop (i5-14400F, RTX 5060). Mattes run on the CPU there: the ONNX runtime's CUDA provider needs cuBLAS 12 and cuDNN 9, which are not installed, so the "real time on CUDA" target is unmeasured.

| Action                                                           | Budget                                       | Measured                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Job throughput, 1080x1920 30 fps talking head, CPU, four threads | Record it                                    | 90 frames in 30.2 s with model load, about 3 frames a second (u2net at 320x320: 277 ms a frame on four threads, 339 on eight)                                                                                                       |
| Job memory                                                       | Record peak RSS                              | About 1.05 GB for the worker                                                                                                                                                                                                        |
| Progress updates                                                 | At most 4 a second, one small message        | About 3 a second, about 200 bytes each                                                                                                                                                                                              |
| Shrink or Soften step, 1920x1080 clip                            | Within two frames                            | Changed on the first animation frame, 13 to 21 ms, headless with the GPU                                                                                                                                                            |
| Playback with one Remove clip over V1, 1080p                     | Keeps its pacing                             | 26.2 to 26.5 frames painted a second, the same as the top clip scaled to 50% with no matte. Keep, where the top clip covers V1, paints 30.2. Starting playback with two visible 1080p layers stalls 550 ms with or without a matte. |
| 1,000-clip timeline with GPU playback                            | No work for clips that keep their background | Three alternating runs against the same build without background removal: playback 59.2 to 60.0 fps on both, ripple medians and trim times within run-to-run noise                                                                  |

## Timeline engine

`bun run bench:timeline` measures the timeline engine on a transcript-cut composition: 240 linked picture and sound pieces plus 20 titles, 500 clips in 75 KB of HTML. It reports median milliseconds over 31 runs and exits with an error when a step exceeds its budget. The batch is a ripple delete near the start, a razor across every track, and a ripple trim, so most clips move. A second case lifts 1,000 of 2,000 clips in one batch, as select all and delete would; each removal first checks that the clip owns its bytes.

| Step                                        | Budget | November 10, 2026 |
| ------------------------------------------- | -----: | ----------------: |
| Parse HTML and settings into the projection |  10 ms |            3.5 ms |
| Apply the three-command batch               |   5 ms |            1.8 ms |
| Locate attributes and generate the edits    |   5 ms |            1.9 ms |
| `POST /commands` with history, median of 11 |  50 ms |           18.0 ms |
| Lift 1,000 of 2,000 clips: apply            |  20 ms |            1.1 ms |
| Lift 1,000 of 2,000 clips: generate edits   |  20 ms |            5.4 ms |

The request includes reading the source and settings, checking media files for lengths, two parses (before the edit and to verify the written result), and the history write. These figures were taken on a shared machine (load average about 4). Parsing builds the HTML spec tree with parse5. Generating edits scans the opening tags once to find attribute offsets. The ownership check visits only the clip's subtree and the owned bytes that can reach its range, found by binary search on a running maximum of their ends (text fostered out of a table can span later tags, so the ends alone are not sorted); scanning every node per removal took 121 ms for the 1,000-clip lift.

## Editor playback

Playback must hold the display rate with no React work per frame. On November 10, 2026, headless Chromium played a 12-second, 30 fps composition with two 1080p H.264 clips, a title, and music in the new editor at 1720x1050. The page counted animation-frame intervals, React commits through the devtools hook, and DOM changes outside the timecode.

| Mode        | Page frames | Frames over 25 ms | React commits | Other DOM changes |
| ----------- | ----------: | ----------------: | ------------: | ----------------: |
| Stopped, 3s |     60.3 /s |                 0 |             0 |                 0 |
| Play 1x, 4s |     60.3 /s |                 0 |             1 |                 3 |
| Shuttle 2x  |     60.3 /s |                 0 |             2 |                 4 |
| Shuttle 8x  |     60.0 /s |                 0 |             4 |                 6 |
| Reverse 2x  |     60.3 /s |                 0 |             2 |                 5 |

The commits and DOM changes are the transport buttons and shuttle readout changing state once per key press. The timecode is written directly, twice per composition frame.

## Playback log

The editor keeps a local record of how real playback kept up, so a slow session comes with numbers. While the timeline plays, it writes one line every 5 seconds of playback and one at stop to `<data dir>/logs/playback.jsonl` (`~/.local/share/cutroom` unless `CUTROOM_DATA_DIR` says otherwise). At 2 MB the file becomes `playback.1.jsonl`, replacing the older one. A line names the project by id only. Nothing leaves the computer, and parked or scrubbing, the editor records nothing.

Each line holds the frames due, the frames on time, the longest gap between new pictures, the path (`gpu` for the footage pipeline, `html` for HyperFrames), why the footage pipeline is not drawing on the `html` path, the clip count, the playback rate, tasks over 50 ms as a count and a longest, and whether the interval had a seek (a loop wrapping), a hidden tab, an export, or media jobs (proxies, peaks, frames) running.

A frame is due for each display frame in which the playback clock asks for a new picture, at most one per display frame. The counter takes the display to refresh at least 60 times a second, since it cannot tell a slower display from a loaded page: on a 30 Hz display a 60 fps timeline reads 50% on time, which is the share of its frames a viewer sees. On the `gpu` path it is on time when the pipeline drew a new picture before the next display frame. That picture can be one the playhead has just left: the count says whether the picture moved, not how far it trails the playhead. On the `html` path it is on time when the playhead advanced on that display frame, which measures the playback clock rather than the picture. A hidden tab stops display frames, so the time it was hidden is not counted as missed frames, though the line's length still includes it.

`bun scripts/playback-summary.ts [data dir]` prints, by path and clip count, the median share of frames on time and the share 95% of 5-second lines reach, the median and 95th-percentile longest gap, and the most common reasons the footage pipeline stopped.

On December 10, 2026, 1,000-clip playback under 4x CPU throttle on a machine without a GPU, five runs, the log's on-time share was within 0.2 to 1.4 points of the share of distinct numbered pictures read from the tab's screencast over the same playback.

## Editor timeline

The timeline must stay at the display rate with 500 clips. On November 10, 2026, Chromium 1720x1050 (headless, hardware GL) opened the timeline benchmark's composition in the new editor: 240 linked picture and sound pieces cut from one 720p H.264 file plus 20 titles, ten minutes at 30 fps. Each gesture was driven at one input event per frame under a Chromium trace. A late frame is an animation-frame interval over 20 ms. The machine was shared (load average 3 to 11), and three runs are summarised.

| Gesture                                          |     Page frames |    Late frames |  Worst frame | Main thread per frame |
| ------------------------------------------------ | --------------: | -------------: | -----------: | --------------------: |
| Ctrl+wheel zoom, fit to 32 px per frame and back | 59.1 to 59.4 /s | 9 to 11 of 910 |  33 to 67 ms |        9.3 to 11.7 ms |
| Zoom buttons, four in and four out, eased        |   58.4 to 60 /s |  0 to 3 of 185 |  17 to 67 ms |         3.9 to 4.3 ms |
| Scroll through time at 2 px per frame            |           60 /s |       0 of 920 |      16.8 ms |         0.9 to 1.3 ms |
| Marquee across three tracks                      |           60 /s |       0 of 265 |      16.8 ms |         1.3 to 1.6 ms |
| Play 1x, 5 s                                     |   58.8 to 60 /s |  0 to 2 of 340 |  17 to 83 ms |         3.6 to 5.1 ms |
| Shuttle 8x, 6 s, paging                          |     43 to 47 /s |       78 to 93 |        67 ms |           31 to 33 ms |
| Shuttle 8x with the timeline hidden              |           44 /s |             69 |        83 ms |                 33 ms |
| Scrub the ruler                                  |     47 to 59 /s |       9 to 133 | 33 to 117 ms |           19 to 26 ms |

At fit, all 500 clips are on screen as one element each. A zoom step writes `--ppf` and one scroll offset; the style pass for 500 clips is about 3 ms of the main-thread time above. The late zoom frames are the steps where React mounts or unmounts clips and labels as the view crosses a mounted range. Scrolling runs on the compositor: 40 clips are mounted at 2 px per frame and a render happens every half view.

### Clip bodies

During a ripple, the canvas sums the offsets of the moving clips by ID once per paint. Filmstrips and waveforms use those offsets to stay with their clip boxes, including when several edits animate together. The offline indicator also resolves each distinct source once per composition and file listing.

Filmstrips and waveforms must not cost the timeline its frame rate. On November 10, 2026 the same 500-clip composition was opened over real media (a twelve-minute 720p H.264 file with sound, so 240 filmstrips and 240 waveforms) in Chromium 1720x1050, headless with hardware GL. Each gesture was driven one input event per animation frame. The first three columns are animation-frame intervals without tracing, two runs each; a late frame is an interval over 20 ms. Main thread per frame is thread time from a separate traced run, which also slows the page. Load average was 1 to 6.

| Gesture                                       |  p95 before | p95 after |                Late before |    Late after | Main thread per frame, before to after |
| --------------------------------------------- | ----------: | --------: | -------------------------: | ------------: | -------------------------------------: |
| Ctrl+wheel zoom, fit to 32 px per frame, back |     33.4 ms |   16.8 ms |            113, 117 of 910 |   1, 0 of 910 |                        16.3 to 10.8 ms |
| Ctrl+wheel zoom, fit to 2 px per frame        | 33 to 50 ms |   16.8 ms | 36 to 46 of 120, four runs | 0 to 2 of 120 |                        26.3 to 11.7 ms |
| Scroll time at 2 px per frame, 8 px a frame   |     16.8 ms |   16.8 ms |                0, 2 of 900 |   0, 0 of 900 |                          3.3 to 3.9 ms |
| Scroll time at 32 px per frame, 8 px a frame  |     16.8 ms |   16.8 ms |                2, 1 of 900 |   1, 0 of 900 |                          2.7 to 3.0 ms |
| Play 1x at fit, 5 s                           |     16.8 ms |   16.8 ms |                0, 0 of 300 |   0, 0 of 300 |                          3.1 to 2.5 ms |
| Play 1x at 2 px per frame, 5 s, paging        |     16.8 ms |   16.8 ms |                0, 0 of 300 |   1, 0 of 300 |                          3.0 to 2.9 ms |

Before is main without clip bodies. It missed frames while zooming near fit because every zoom step restyled every element under the grid: `--ppf` was inherited, so about 790 elements per step. With `--ppf` not inherited and clips placed in percent, a step restyles about 100. Drawing the bodies costs about 0.7 ms of script per zoom step, averaged over that sweep under a sampling profiler, and nothing while scrolling or playing: the canvas is drawn again only when the zoom changes, about every half view of scrolling, and when media arrives. React committed 0 or 1 times in five seconds of playback, and about once per five zoom steps, as before, when the view leaves its mounted range.

At 32 px per frame every filmstrip tile is its own frame from the server. Frames are asked for only after the view has rested 150 ms, and a move drops every request not yet sent, so scrolling there draws the sprite's frames and costs the same as at any other zoom.

### Audio clip finish

On November 10, 2026 the same 500-clip workload was checked at 1720x1050: 240 linked picture and sound pieces plus 20 titles, over a twelve-minute H.264/AAC file. Muted Chromium used ANGLE on an NVIDIA GeForce RTX 5060. Each run swept Ctrl+wheel zoom from fit to 32 px/frame and back for 910 animation frames, then scrolled at 2 px/frame by 8 px per frame for 900 frames. There were two runs per build. Before is `d315fb5`; after includes the audio clip finish. Gaps use `performance.now()` at callback entry and include all late frames. The machine was shared.

| Gesture |      FPS before | FPS after | Callback p95 after | Gaps over 20 ms after |
| ------- | --------------: | --------: | -----------------: | --------------------: |
| Zoom    |       56.8–58.2 | 59.5–59.7 |       18.7–18.8 ms |  32 of 909, both runs |
| Scroll  | 60.0, both runs | 59.5–60.0 |       17.1–17.8 ms |          15, 1 of 899 |

The averages stay near 60 fps, with occasional missed frames. Source peaks are remapped to the dB display scale once per fetched range, with no new animation loop. Gain overlays use the existing 28 px label threshold, since narrower clips cannot fit the trim margins and fade handles. Unautomated fades draw only endpoints and knees instead of 33 sampled vertices.

### Dragging

500 clips referencing a generated 15-second 320x180 H.264/AAC file, reused across the linked picture and sound pieces, fit view at 0.06776 px/frame, 415 clips following a ripple trim, Chromium 1720x1050. Hardware renderer verified as ANGLE on NVIDIA GeForce RTX 5060, OpenGL ES 3.2. Each run sent native pointer moves from an independent 60 Hz source for ten seconds, with the CPU profiler running. Callback gaps use `performance.now()` at actual callback entry, not RAF's supplied timestamp. These measurements were taken on the fix based on `3287a9d`, before the notes integration.

| Measurement                        |   00d1c00 | Rebased fix |
| ---------------------------------- | --------: | ----------: |
| Pointer moves handled              | 562 / 600 |   571 / 601 |
| Pointer updates handled per second |      56.2 |        57.0 |
| Pointer handler median             |   14.1 ms |      3.7 ms |
| Pointer handler p95                |   16.1 ms |      4.6 ms |
| Actual animation callback gap p95  |   30.0 ms |     27.4 ms |
| Input age at handler entry p95     |   16.8 ms |     17.1 ms |

The profile found a bounds read for the drag readout after hundreds of transform writes. Moving that read before the writes removes forced layout from the pointer handler. Synchronous input work falls, but sustained throughput stays around 56 to 57 updates per second, and animation callback p95 is still 27.4 ms. This does not establish 60 fps. Full-page rendering still needs work.

Pointer movement renders no React components and sends no edit request while the pointer is down. A pointer move that stays on the same frame and track writes only the readout's transform. One that reaches a new frame runs the shared engine for the preview, writes transforms to the mounted clips that move, and redraws the canvas. A clip whose length changed also gets the held length written into its duration label, with one custom property that carries the label to the held edge by transform. A roll writes two such labels, or four with linked sound. Bounds for the readout are measured before those writes.

Shuttle and scrubbing are slow on this composition because of the preview, not the timeline. With 480 media elements in the page the HyperFrames runtime does heavy work on every frame it is asked to show: main-thread script is about 30 ms per frame at 8x and 20 to 25 ms while scrubbing. The `seek()` call itself is the smaller part, about 4 to 5 ms at the median in review and about 14 ms while scrubbing; the rest is the runtime's own per-frame work. The timeline's script is 0.1 to 0.2 ms per frame in those rows, and hiding it changes nothing. At 1x the runtime plays its media itself, so playback holds the display rate.

### Ruler skim at 1,000 clips

`e2e/ruler-skim.spec.ts` sweeps the pointer 600 px across the ruler in 30 frames, four moves each, and checks that the skim line follows every frame without reading layout or decoding. On a real GPU it fails on any frame interval over 33.4 ms. CI runs Chromium on SwiftShader, where the display compositor draws each frame on the CPU. On a runner short of cores, that drawing sets the frame interval while the page's main thread waits. Pinned to two cores, frames took 50 to 133 ms while no main-thread task used more than 7 ms of CPU. With the GPU on the same two cores, frames held at 16.7 ms. A 50 ms frame-interval check failed main twice in December 2026 on a single 67 ms frame, and it never caught the stalls below.

On software the check is the main thread's CPU time during the frame after each step's task starts, below one 60 Hz frame. It counts the app's work and leaves out the runner's rasterizer. Taking one frame of wall time keeps out tasks that only share a frame because the software compositor stretched it. Runs on December 8, 2026, used the 1,000-clip sweep with system Chromium on SwiftShader, at a 1-minute load of 8 or below:

| Build and cores                           | Old check failed | New check failed | Worst frame CPU |
| ----------------------------------------- | ---------------: | ---------------: | --------------: |
| main, 4 cores                             |          0 of 20 |          0 of 20 |          8.9 ms |
| main, 2 cores                             |         10 of 18 |          0 of 20 |         13.2 ms |
| 20 ms stall on one move, 4 cores          |          0 of 10 |          9 of 10 | 16.3 to 22.8 ms |
| 5 ms stall on every move, 4 cores         |          0 of 10 |         10 of 10 | 23.8 to 25.2 ms |
| 15 ms timer task after each step, 4 cores |          0 of 10 |         10 of 10 | 18.5 to 21.1 ms |

Two more old-check runs on two cores timed out loading the project, before the sweep. The injected stalls wait on the clock, so a stall preempted under load spends less CPU than its length; the one 20 ms stall that passed spent 16.3 ms. A regression that adds work spends all of it.

### Zoom and ripple edits

A change to the timeline length at the scroll origin uses the viewport dimensions already measured by the resize observer. Mounting, resizing, and edits while scrolled still read the current dimensions and offsets. Fit and edits keep their existing zoom and scroll behavior.

The November 11, 2026 comparison used production builds on `81ba7b5`, before and after the timeline changes, Bun 1.4.4 and Chromium 155.0.8059.84 with SwiftShader, at 1720x1050 in dark mode. The workload has 190 or 240 linked picture/sound pairs and 20 titles. They reference a generated 60-second 640x360 H.264/AAC file, with actual filmstrips and waveform peaks loaded through the media service. Each project waits for the viewer's first confirmed paint and a 4.5-second warm-up.

There are three runs per build and size. Key zoom sends twelve inputs 100 ms apart and samples at least 300 ms after the last one. Wheel zoom sends sixteen inputs, one per displayed frame. Ripple delete removes the fourth linked pair in Fit, followed by undo, redo and restoration; Fit is measured after twelve zoom steps. Edit windows last one second. Frame gaps use `performance.now()` at animation callback entry. Long tasks come from `PerformanceObserver`.

All frame times are milliseconds. Long tasks are count/longest milliseconds, across the three runs. The machine was shared, so the maxima include scheduling noise.

#### 400 clips

| Interaction   | Before p50 |  p95 |   max | After p50 |  p95 |  max | Long tasks before → after |
| ------------- | ---------: | ---: | ----: | --------: | ---: | ---: | ------------------------- |
| Key zoom      |       18.5 | 50.7 | 121.0 |      16.7 | 23.7 | 66.9 | 7/119 → 4/66              |
| Wheel zoom    |       17.2 | 48.0 |  88.4 |      16.7 | 27.1 | 64.1 | 3/122 → 3/77              |
| Ripple delete |       16.8 | 77.0 | 171.4 |      16.7 | 44.6 | 78.2 | 3/161 → 3/76              |
| Undo          |       16.8 | 60.0 | 111.9 |      16.7 | 40.9 | 70.0 | 4/64 → 0/0                |
| Redo          |       16.8 | 49.1 | 113.1 |      16.7 | 47.0 | 80.4 | 3/70 → 0/0                |
| Fit           |       16.7 | 20.1 |  63.1 |      16.7 | 16.8 | 27.8 | 3/62 → 0/0                |

#### 500 clips

| Interaction   | Before p50 |  p95 |   max | After p50 |  p95 |   max | Long tasks before → after |
| ------------- | ---------: | ---: | ----: | --------: | ---: | ----: | ------------------------- |
| Key zoom      |       16.6 | 30.3 | 102.2 |      16.7 | 25.5 |  75.5 | 4/101 → 4/74              |
| Wheel zoom    |       16.7 | 29.0 |  67.8 |      16.7 | 27.9 |  65.1 | 3/86 → 3/88               |
| Ripple delete |       16.7 | 53.7 | 116.5 |      16.7 | 60.7 | 126.8 | 3/114 → 3/118             |
| Undo          |       16.7 | 45.0 | 101.9 |      16.7 | 46.0 |  75.8 | 0/0 → 0/0                 |
| Redo          |       16.7 | 49.6 | 136.8 |      16.7 | 57.3 |  69.6 | 1/82 → 0/0                |
| Fit           |       16.7 | 17.0 |  43.9 |      16.7 | 16.8 |  34.7 | 0/0 → 0/0                 |

The 400-clip maximum key-zoom frame fell from 121.0 to 66.9 ms, and ripple from 171.4 to 78.2 ms. At 500 clips, ripple p95 rose from 53.7 to 60.7 ms and maximum from 116.5 to 126.8 ms. Fit now has a separate finite rescale after the gap closes. (Since November 12, 2026 an edit no longer changes the scale at all, so a fitted ripple is only the gap closing and that rescale is gone.) These measurements do not establish a steady 60 fps during edits.

Tracing found synchronous style/layout under viewport geometry reads and repeated whole-lane selector scans in edit motion. The viewport now reads size and offsets on resize/scroll, reads animation tokens before writes, and skips an unchanged scroll write. Motion finds moved clip nodes in one pass. Clip bodies were already memoized, canvas drawing was a smaller part of these stalls, and the 500-clip engine batch still applies in about 2 ms; neither the canvas representation nor engine normalization changed.

`CUTROOM_PERF_DIR=artifacts/timeline-performance bun run bench:timeline-ui` reproduces the three-run production workload. `bun run test:perf` also runs three passes per size. Key zoom requires a median per-run maximum frame gap below 150 ms. For ripple, the median of the per-run maxima must stay below 190 ms and every gap below 250 ms. The frames after each edit's first frame have their own budget: take each ripple's 90th-percentile gap after that frame, and the median of the three must stay below 100 ms. That catches an edit that stays choppy after the first frame. Per-run maxima catch a pause that recurs once per edit, and the ceiling catches a single freeze, including on the first edit after opening the project.

The original single-maximum gate failed export PR #61. In CI run `42989564025`, the 400/500-clip ripple maxima were 174.1/168.1 ms, with one long task of 159/164 ms and second-worst frames of 118.4/81.3 ms. The worst gap was the first frame after Delete, as in the other inspected failures. These are real first-edit stalls; the samples alone do not establish whether code or runner speed caused them. The subsequent 150 ms median gate tolerated one slow interaction run. The original 400-clip before-build median was 163.7 ms, versus 68.2 ms after. That median alone would pass today. CI runs the budget in its own job, on a fresh runner beside four browser-suite shards and a separate format, type, and unit-check job. Browser shards split at test boundaries with one worker each; the list reporter records per-test durations in CI logs. The 150-edit document and decoded-frame resource budgets run in the performance job alongside the frame-time budgets, so those long workloads do not accumulate in the last browser shard.

Playwright has a 27-minute budget per browser shard. The 30-minute job limit also covers runner setup and the production build. If the runner stays alive for a minute after the last test result, the teardown watchdog fails the run and logs active Node resources and direct child processes.

Until November 23, 2026, the choppiness budget was a pooled p95 below 125 ms over all ripple frames. CI runners draw about 25 frames in each one-second ripple, so that p95 was roughly the fourth-slowest of 75 frames and mostly measured the three first frames after Delete. In 724 CI samples from November 21 to 23, it missed 125 ms in about 2% of jobs, spread evenly over both days and with no change after #417 or #422. Each miss had all three first frames slow, between 123 and 194 ms, while the median-of-maxima budget passed. The settling budget leaves the first frame to the maxima. On a 4-core SwiftShader run it read 46 to 59 ms, and 74 ms on the #419 failure where the old p95 read 134 ms. A test page that blocked every frame for 45 or 90 ms during the second after Delete read 103 to 106 ms and 146 to 151 ms.

`CUTROOM_PERF_RUNS` overrides the positive integer run count. The default is three. The median uses the upper middle value, so with one run it equals that run's maximum. The `frame-times.json` attachment and `CUTROOM_PERF_DIR` output keep every frame gap and long task. Passing CI jobs log the summary and each ripple run's first and worst frame gaps. Set `CUTROOM_PERF_TRACE=1` for compressed Chromium traces. Profiled runs retain timings and check behavior; budgets run without the profiler's overhead.

The exact parent of #59 is `006fa27`, not the historical `81ba7b5` before-build above. A later check compared production builds of `e5c593f` and `006fa27`, with three independent sessions per build and condition, three interaction runs per size in each session, Bun 1.4.4 and installed Chromium 155 with SwiftShader at 1720x1050. Without injected load on the shared host, main passed all three sessions; the parent passed two and failed one. Its 500-clip ripple median was as low as 101.4 ms, while main reached 116.8 ms. With both builds pinned to four logical CPUs and two busy workers on the same CPUs, both failed all three sessions. These distributions do not support a gate that reliably rejects that exact parent while accepting main. The budget preserves the signal in the original #59 samples, rather than claiming to detect every reversion of that patch.

On the same host, main passed the old one-run gate both before and after all 158 functional browser tests left 168 projects in the data directory. Ripple maxima were 75.5/90.4 ms on fresh data and 70.9/87.5 ms afterward, at 400/500 clips. Both checks took about 42 seconds. Three passes took 93–103 seconds, excluding the unchanged production build. The CI job limit is 20 minutes so this added minute fits after the functional suite; the existing #62 job had already taken 14m53s against the old 15-minute limit.

[An unchanged-main branch control](https://github.com/AksharP5/cutroom/actions/runs/42999124119) passed the old gate, so branch identity alone did not reproduce the failures. A [paired CI comparison](https://github.com/AksharP5/cutroom/actions/runs/43002141979) then built exact main `e5c593f` and export head `0eebac9` on one runner with Chromium 158. Both passed normally: median ripple maxima were 85.8/84.8 ms for main and 83.4/93.3 ms for the export build, at 400/500 clips. With identical 2× browser CPU throttling, both failed: main reached 159.0/206.7 ms and export reached 168.7/191.0 ms. Separate profiled passes showed comparable style/layout work over the same element counts; their timings include profiler overhead. This did not reproduce an export-specific ripple regression. It confirms that the absolute ceiling can fail the shared baseline when execution slows; repetition only protects against one slow run, not a consistently slow environment.

[Raw timings, matching worst-frame trace excerpts and compressed traces](https://github.com/AksharP5/cutroom/tree/pr-assets/timeline-frame-rate) include browser, renderer and viewport metadata. The separate profiled 400-clip pass had a worst frame of 104.7 ms before and 84.8 ms after. Those screenshots plot the actual Chromium events and source-map locations; the tables use untraced runs.

### November 20–21 CI sample

These are 50 performance job attempts with complete logs, including 10 on main and 40 on branches. Each range covers one score per job and clip count.

| Jobs   | Clips | Ripple p95, ms | Median worst gap, ms | Worst gap, ms |
| ------ | ----: | -------------: | -------------------: | ------------: |
| Main   |   400 |      37.4–74.9 |           53.7–110.1 |    59.2–128.9 |
| Main   |   500 |      46.2–65.7 |           68.9–116.0 |    71.9–130.3 |
| Branch |   400 |     39.3–146.3 |           47.3–178.7 |    63.8–205.1 |
| Branch |   500 |     37.8–158.0 |           65.4–184.0 |    70.2–210.2 |

The old ripple rule failed 11 job attempts. Replaying the new rules fails four, including both slow #368 attempts. The passing #368 job's 500-clip p95 was 61.9 ms, versus 133.4 and 151.4 ms in the failures. Those two samples also had higher zoom and selection timings. The sample shows sustained slow edits, but runner and code costs are difficult to separate from these runs. [Slow #368 attempts](https://github.com/AksharP5/cutroom/actions/runs/44878138761/attempts/1), [passing #368 job](https://github.com/AksharP5/cutroom/actions/runs/44878144963).

Two #367 jobs emitted matching editor chunk hashes. The 500-clip median worst gap was 122.4 ms in one job and 152.4 ms in the other. The failing job's first frame after Delete took 176.0, 152.0 and 152.4 ms across the three edits. The first gap includes a 171 ms main-thread long task. The next two gaps are also long enough for an editor to notice. The first #368 edit reached 210.2 ms on its second attempt. These pauses remain in the recorded samples. [#367 passing job](https://github.com/AksharP5/cutroom/actions/runs/44889483495), [#367 failing job and trace](https://github.com/AksharP5/cutroom/actions/runs/44889488454).

### First ripple after loading

On November 11, 2026, production builds of `6e6094c` and the first-ripple fix ran on the same host, Bun 1.4.4, installed Chromium 155.0.8059.84 with SwiftShader, at 1720x1050. Each build had three fresh browser/backend sessions, with three interaction runs per size in each session. The table shows the median of the three session medians of per-run maximum frame gaps, in milliseconds.

| Gesture | 400 clips, before / after | 500 clips, before / after |
| ------- | ------------------------: | ------------------------: |
| key     |               62.1 / 64.4 |               57.4 / 61.8 |
| wheel   |               46.2 / 48.3 |               58.1 / 55.1 |
| ripple  |               67.2 / 59.1 |               87.2 / 62.4 |
| undo    |               55.4 / 50.1 |               67.7 / 54.9 |
| redo    |               58.1 / 56.6 |               72.1 / 55.1 |
| fit     |               26.5 / 22.2 |               32.1 / 29.7 |

The 500-clip ripple median fell from 87.2 to 62.4 ms. The three after-session ripple medians were 60.1/49.1/59.1 ms at 400 clips and 62.4/50.7/77.4 ms at 500. First-ripple maxima were 57.4/43.7/77.2 and 62.6/67.3/77.4 ms respectively. The key-zoom results do not show a speedup. The 150 ms budget and the workload are unchanged.

Separate one-run traces found the first 400/500-clip ripple frame fell from 82.2/97.3 to 50.0/60.3 ms. Its largest style pass still covered 782/982 elements, since this edit moves almost every clip, but fell from 31.0/35.3 to 9.2/13.2 ms. Layout in that frame fell from 14.6/17.3 to 10.9/14.0 ms. The worst remaining ripple gaps were later, at 317/402 ms after input: 61.0/65.8 ms, with a largest style pass of 2/41 elements taking 0.126/0.265 ms and total layout of 0.803/0 ms. Traced frame times include profiling overhead.

Clip positions now divide by a fixed coordinate span, while only the grid uses the changing project length. Layout containment keeps that coordinate box out of the scroll extent. Edit motion writes moved clips' translations in one finite animation-frame callback instead of starting a Web Animation per element. It calculates easing once per edit, adds overlapping slides, and uses the document animation clock shared with Fit. The recording indicator keeps its own project-length width.

Paired 500-clip screenshots freeze both animation clocks at 110 ms, then capture the settled Fit. The sampled clip bounds match exactly at both points. The mean RGB channel difference is 0.109/255 mid-slide and 0.021/255 after Fit, with small rasterization differences visible in the raw comparison. Existing browser checks also cover interrupted Fit, overlapping undo, held trims, and recording against the playhead.

[Every session's median maximum and p95, raw frame samples, traces, capture method, and matching images](https://github.com/AksharP5/cutroom/tree/pr-assets/ripple-first-edit) are retained separately from the source branch. Reproduce with `CUTROOM_PERF_DIR=... bun run test:perf`; set `CUTROOM_PERF_TRACE=1 CUTROOM_PERF_RUNS=1` for the separate profiling pass.

#### Ripple animation timing

On the 500-clip workload, the timeline read the animation's CSS duration after React changed the clip positions. A Chromium trace attributed 16 ms of synchronous layout to that read in the first Delete frame. Applying the clip translations then required a separate style pass over 982 elements. The same layout happened on subsequent edits, where command processing was already warm.

The timeline now reads the slide duration and easing alongside its initial track sizes. It refreshes the timing when the reduced-motion preference changes and honors an inline override on the lanes. The browser can lay out the new positions and their first animation offsets together.

#### Ripple near the start

With GPU playback on, a ripple delete near the start of the 1,000-clip scale fixture took longer to reach the viewer than one near the end. In Fit, every clip after the cut slid about 2.5 px over 220 ms. Each animation frame restyled about 1,990 clip elements, 30 to 36 ms of style work per frame, against about 5 ms for a ripple at shot 400. The footage pipeline's decode and draw queued behind those frames and painted after the slide ended. Emulating reduced motion took the early paint from about 350 to 100 ms.

Clips now land at once when they move less than 4 px or stay off screen for the whole slide. Only clips whose slide crosses the visible lanes are restyled.

Paired runs on November 22, 2026, headless Chromium on the GPU (`CUTROOM_E2E_GPU=1`), 1720 × 1050. Each run made three ripples at shot 4 and three at shot 400, after a warm-up of each, and alternated main `7e838ce2` with the change. "Paint" is when the pipeline canvas first holds the new source frame, read from its pixels. "Picture" is the first screencast frame showing it. Both are timed from keydown. Medians of 15 samples in Fit (five pairs) and 9 at ten zoom steps in (three pairs):

| View, position   | Picture, main | Picture, change | Paint, main | Paint, change |
| ---------------- | ------------: | --------------: | ----------: | ------------: |
| Fit, shot 4      |        372 ms |          123 ms |      357 ms |        106 ms |
| Fit, shot 400    |        218 ms |           76 ms |      141 ms |         64 ms |
| Zoomed, shot 4   |        113 ms |           99 ms |       82 ms |         66 ms |
| Zoomed, shot 400 |         97 ms |           96 ms |       61 ms |         62 ms |

#### Dense clips at Fit

At Fit, linked picture and sound in a joined run can be less than two body pixels wide after the one-pixel cut seam. The filmstrip canvas draws the plain bodies and rails for those clips. Selected clips and clips with their own controls or states still have positioned elements. A zoom key out of Fit draws the new zoom at once and keeps the canvas bodies for two more frames, so the key's frame mounts no clip boxes; then the boxes take over. A pointer press, Fit, another timeline or a change of length hands them over at once. This saves layout on the early ripple that moves most of the timeline. The same timeline positions drive the canvas, pointer hits, and the moving selection outline.

On November 28, 2026, three alternating pairs of production builds ran on the same desktop in muted Chromium 155.0.8059.84 with GPU playback on at 1720 × 1050. The 1,000-clip scale fixture runs for 15 minutes at 60 fps. Each session clicked a clip in Fit, pressed Delete, then undid it. It ran three times near shot 8 and twice near shot 400. The table measures from the trusted key event to the first captured screen frame showing the expected numbered picture. The control was `94cb3b88`.

| Edit         | Samples per build | Control p80 | Dense Fit p80 |
| ------------ | ----------------: | ----------: | ------------: |
| Early Delete |                 9 |    188.0 ms |      108.6 ms |
| Early Undo   |                 9 |    297.2 ms |       88.4 ms |
| Late Delete  |                 6 |     85.7 ms |       66.1 ms |
| Late Undo    |                 6 |    100.8 ms |       53.3 ms |

Every trial showed the expected picture and restored the source bytes on Undo. The first Delete in each fresh browser took 168.0–188.0 ms on the control and 108.5–139.5 ms with dense Fit. These are results for the numbered fixture on one desktop. In two matched 1,000-clip wheel sweeps, the first step out of Fit mounted the usual boxes and gave a longest frame gap of 49.9–50.0 ms, up from 16.8–33.3 ms. Both builds had a 16.7 ms median frame gap. The 500-clip work probe kept its baseline wheel counts. Run `bun run build && bunx playwright test e2e/timeline-fit.spec.ts` for filmstrip, selection, motion, and zoom coverage. Run `bun run test:perf` for the existing work and frame-time budgets.

## Work counts

Frame-time budgets measure what users feel, but on shared CI runners they need repeated runs and still fail when a runner is slow (see Zoom and ripple edits). `e2e/timeline-work-performance.spec.ts` gates the same hot gestures on how much work they cause instead, which depends on the code and not on the runner.

Each gesture runs once on the 500-clip `timelineWorkload` under a `devtools.timeline` trace. The counts are:

- **Forced style and layout**: recalculations and layouts that run inside script, because script read style or geometry after changing the page. The browser would otherwise do that work once, when it draws. This is what a misplaced `getBoundingClientRect` or `offsetWidth` adds.
- **Layouts** and **restyled elements** in the editor, from the trace's `Layout` and `UpdateLayoutTree` events for the editor's frame.
- **React commits**, through a devtools hook installed before the editor loads.
- **Clip-body redraws**: full clears or resizes of the `.tl-bodies` canvas.
- **Forced style and layout in the preview**, the sandboxed frame that runs in its own renderer. Playback is counted per frame the preview drew, since its runtime plays on its own clock.

Gestures are driven a fixed number of steps, each followed by animation frames, so counts follow inputs rather than time. Edits are measured until the viewer shows the new revision and the editor has had no commit or redraw for 30 frames. Key zoom and the edits budget restyled elements too, since they no longer ease or slide.

Measured on main `f736424`, November 15, 2026, Chromium 155 at 1720x1050: six unthrottled runs and runs with the editor's CPU throttled 4x and 6x. Every budget is the highest count seen plus a margin.

| Gesture                     | Count                 |    Main | Budget | Deliberate regression                                              | With it |
| --------------------------- | --------------------- | ------: | -----: | ------------------------------------------------------------------ | ------: |
| Ctrl+wheel zoom, 16 steps   | Restyled elements     |   2,387 |  4,400 | `--ppf` inherited again                                            |  27,945 |
| Ctrl+wheel zoom, 16 steps   | Forced style, layout  |      32 |     40 |                                                                    |         |
| Scroll, 60 steps of 8 px    | Layouts               |       5 |     10 |                                                                    |         |
| Key zoom, 6 eased steps     | Layouts               |      18 |     24 |                                                                    |         |
| Key zoom, 6 steps           | Restyled elements     |   1,846 |  2,800 | The 200 ms zoom ease again                                         |   7,165 |
| Ripple delete, undo         | Restyled elements     |   67-78 |    400 | The 220 ms edit slide again                                        |  12,800 |
| Drag a clip, 40 moves       | Forced style, layout  |       7 |     12 | Read the readout's `offsetWidth` after the per-move writes         |      64 |
| Trim a clip's end, 40 moves | Forced style, layout  |     4-6 |     10 | Same                                                               |      52 |
| Scrub the ruler, 40 moves   | Forced style, layout  |       0 |      4 | Read the playhead's bounds after writing its position, every frame |      82 |
| Scrub the ruler, 40 moves   | React commits         |       2 |      4 | Render the timeline on every playhead frame                        |      42 |
| Play 1x for 120 frames      | Forced style, layout  |    9-14 |     20 | Read the playhead's bounds after writing its position, every frame |     141 |
| Play 1x for 120 frames      | React commits         |     2-8 |     15 | Render the timeline on every playhead frame                        |      81 |
| Play 1x for 120 frames      | Preview forced, frame |   13-15 |     24 |                                                                    |         |
| Ripple delete, undo, W      | React commits         |   24-34 |     45 |                                                                    |         |
| Ripple delete, undo, W      | Preview forced        | 744-775 |    900 |                                                                    |         |

The spec budgets every count for every gesture; the table shows the ones each regression tripped and a few others. All counts except clip-body redraws while scrolling (1 to 9, as filmstrip frames arrive) and the preview's work while scrubbing (1,028 to 1,493, as its seeks coalesce) were identical or within a few across runs and throttling, while frame counts for the same gestures varied up to threefold. The check takes about 40 seconds locally, most of it building the workload. Set `CUTROOM_WORK_THROTTLE=4` to see the counts hold under CPU throttling.

Wheel zoom's restyle count depends on the width of the lanes. The workload's clips all have one length, so all of them gain their 1 px gap at the same zoom, which restyles about 600 elements. At some lane widths that happens in the same commit as a remount. At others it gets a commit of its own. On main `d9067fe1` the count was 3,315 at 1720x1050 and 3,942 at 1696x1050. With the 176 px track heads it is 3,891 at 1720 and 3,284 at 1744. The budget rose from 3,600 to 4,400 to cover both cases. The deliberate regression is still over six times the budget.

Every edit forces about 750 style recalculations in the preview, one or two per clip, on every run. That is the current in-place edit path's cost on 480 media elements, and the budget holds it there.

The frame-time budgets above and in Trim preview, Position preview and Track heights stay. They measure what a user sees, and some regressions (a slow style pass over the same elements) change time without changing any count. The counts catch the common regressions on any runner; the ceilings catch the rest when it is large. The noisiest timing assertion, Position's added late-frame rate during playback, pairs with the observation rate and the box-read count. It now counts frames that missed two or more refreshes, as described under Position.

## A preview at rest

A paused preview keeps polling what no event reports: the timeline registry a composition script writes into, and how long the page's animations run. The second takes a page-wide `getAnimations()`, about 2.5 ms at 1,000 clips, and the runtime took it on every 80 ms beat for as long as the project stayed open. HyperFrames slows that beat to a second only after it has captured a GSAP timeline, and Cutroom's documents have none. The beat now stays at 80 ms for the registry and the paused state post, and reads the animations at most once a second, as playback already does. Parking reads them fresh.

On review-8 (1,000 clips, a look, titles, punch-ins and dissolves), parked after a razor and undo, the preview frame's CPU in 5 s windows (headless GPU, load 1.2 to 1.8, main `ad95d862` and the change interleaved):

|                         | main           | this change  |
| ----------------------- | -------------- | ------------ |
| Preview busy per 5 s    | 177 ms, 196 ms | 22 ms, 20 ms |
| Animation scans per 5 s | 60 to 62       | 5            |

The editor page stays at about 15 ms per 5 s either way. `e2e/idle-work-performance.spec.ts` counts the scans of a parked preview at 1,000 clips: at least 3 and under 15 in 5 s, where main took 62.

## Timeline reads

One edit can write several project files, including the composition, `cutroom.json`, `.cutroom/review.json`, and their temporary copies. The editor used to read the timeline and history for each project file event. It now gathers events for 100 ms and answers them with one queued read. Edit responses carry a timeline, and Undo and Redo responses carry the active timeline and history. After an Undo or Redo rewrites only the open composition, the initiating tab can skip the redundant read if the notification matches the exact file it wrote. Changes from other tabs and outside editors still queue a read. Preview invalidation uses its own file events.

The original read coalescing was measured on November 15, 2026 with Chromium at 1720×1050 on a shared machine. Five rounds of razor, undo, redo and an agent marker over HTTP used the interview workload (29 clips) and 300 one-second element clips. Reads are counted per action as `GET /timeline` / `GET /history`. Read time is the sum of those requests' time to first byte, median of five. Server CPU is the server process's user and system time over the same window, in 10 ms steps, and includes the edit itself and preview work.

| Action, 300 clips | Reads before | Reads after | Read time before | Read time after | Server CPU before | Server CPU after |
| ----------------- | -----------: | ----------: | ---------------: | --------------: | ----------------: | ---------------: |
| Edit (E)          |    5-7 / 5-7 |       1 / 2 |           240 ms |           72 ms |            570 ms |           500 ms |
| Undo              |    4-6 / 4-6 |       2 / 2 |           222 ms |           84 ms |            550 ms |           500 ms |
| Redo              |    4-6 / 4-6 |       2 / 2 |            48 ms |           26 ms |            240 ms |           230 ms |
| Agent edit        |        3 / 3 |       1 / 1 |            27 ms |            8 ms |            100 ms |            80 ms |

The interview workload showed the same counts. Read time fell from 28 to 5 ms per edit and 16 to 5 ms per agent edit. An outside edit showed about 70 ms later, from a median of 153 to 225 ms between the request and the last read, because the editor waited for the related events. The editor's own edits showed before the server answered. `e2e/timeline-reads.spec.ts` checks the current read counts, byte-exact Undo and Redo, and an outside edit arriving while the Undo response is in flight.

Project file events for the notebook use a 100 ms quiet period and a 500 ms limit from the first unanswered event. A review ledger update keeps the existing note file when its bytes are unchanged.

## Saving linked timelines

On November 20, 2026, the local server handled 12 saves of each edit on the numbered 1080p60 dialogue fixture. The 1,000-clip project runs 15 minutes and contains 486 linked picture and sound pairs, a music bed, titles and dissolves. Each edit was followed by Undo and the next revision was read from the server. The round trip includes receiving and parsing the JSON in the local benchmark client. Times are medians, compared with `5f20f8d4`.

| Clips | Edit          | Server before | Server after | API round trip before | API round trip after |
| ----: | ------------- | ------------: | -----------: | --------------------: | -------------------: |
|   100 | Ripple delete |         42 ms |        26 ms |                 42 ms |                27 ms |
|   100 | W             |         38 ms |        27 ms |                 39 ms |                28 ms |
|   100 | Razor         |         37 ms |        31 ms |                 38 ms |                31 ms |
| 1,000 | Ripple delete |        255 ms |       121 ms |                257 ms |               123 ms |
| 1,000 | W             |        258 ms |       120 ms |                261 ms |               122 ms |
| 1,000 | Razor         |        255 ms |       117 ms |                257 ms |               119 ms |

At 1,000 clips, median Undo server time was 10–11 ms before and 9–10 ms after. All 72 edits and their undo steps produced identical composition, project settings and clip ID ledger bytes when replayed with the same piece IDs.

Review indexes linked sound by link ID and uses the timeline's clip ownership rules to find authored byte ranges. It skips editor-only fields such as style and source restrictions, and still checks the referenced files on disk. The editor uses one HTML tree for media discovery and timeline projection. It parses each distinct inline clip style once per projection and still projects saved HTML to verify the edit before writing it. Review reads the same shared tree; see below.

## One parse per revision

Before November 27, 2026, one edit at 1,000 clips parsed its 226 KB document four times before the editor's next read: the edit's own read, the readback of the written bytes, review's clip signatures, and the timeline read that follows. The timeline changes and footage plan reads each parsed it again. The server now keeps the parsed tree per distinct document, and each tree its latest projection, so the readback is the only parse. `tests/timeline-parse-once.test.ts` fails when an edit and the next read parse the document more than once.

Measured on November 27, 2026 on a shared machine, in process through the API routes on the numbered 1080p60 camera fixture (`scripts/scale-performance-project.ts`). Each edit is followed by the three reads the editor makes after it: the timeline, its changes and the footage plan. Medians of eight edits per run, three runs per build alternating with `main`; each cell is the median of the three runs.

| Clips | Edit          | Edit before | Edit after | Reads before | Reads after | Edit and reads before | Edit and reads after |
| ----: | ------------- | ----------: | ---------: | -----------: | ----------: | --------------------: | -------------------: |
|   100 | Ripple delete |       38 ms |      29 ms |        39 ms |       16 ms |                 78 ms |                44 ms |
|   100 | W             |       41 ms |      28 ms |        39 ms |       17 ms |                 80 ms |                49 ms |
| 1,000 | Ripple delete |      191 ms |     121 ms |       255 ms |       94 ms |                453 ms |               214 ms |
| 1,000 | W             |      204 ms |     119 ms |       236 ms |       95 ms |                445 ms |               213 ms |

On December 9, 2026, a razor on a 1,000-clip project that loads GSAP saved in 86 ms instead of 91, median of 42 razors per build interleaved with `main`, in process. With a script in the page, an edit works out which clips its animation moved. It now checks only the clips the edit replaced, since a clip it left alone cannot have moved; it used to check all 1,001. A caption or library edit made inside another edit's undo step also reuses that step's read of the composition instead of reading it again: the same razor made that way took 63 ms instead of 70.5.

## Edits, zoom keys and paging in one frame

Keyboard edits (Shift+X, X, E, Q, W, nudges), Undo and Redo, zoom keys, Fit and paging during playback land in the frame of the input. The 220 ms edit slide, the 200 ms zoom ease and the 180 ms page slide are gone; a refused drag still slides its clips back. Each keyboard edit, Undo and Redo instead draws one 3 px seam element per lane it changed, whose opacity fades by CSS animation over 240 ms.

December 2, 2026, headless Chromium on the GPU at 1720x1050, against main `e857414d`:

| Gate                                                                                                |           Main | This change |
| --------------------------------------------------------------------------------------------------- | -------------: | ----------: |
| G3, 500 clips: elements restyled by a ripple delete, its undo                                       | 12,800, 12,792 |      78, 67 |
| G3, 500 clips: elements restyled by six zoom keys                                                   |          7,165 |       1,846 |
| G3, 500 clips: clip-body redraws per ripple delete or undo                                          |             18 |           4 |
| G1, 500 clips: first frame gap after Delete, three runs                                             |    37 to 62 ms | 24 to 39 ms |
| G4, 1,000 clips: dropped frames in 400 ms after the key, five presses each: Ctrl+Z, Shift+X, Ctrl+= |       21, 2, 1 |    11, 0, 0 |
| Paging during 8 s of 1x play at about 2 s across the view (5 pages)                                 |      0 dropped |   0 dropped |

The G1 maxima, 60 to 78 ms on both builds, come 20 to 40 frames after the key, when the server's answer lands. G4's input to paint is unchanged within its 8 ms steps (Shift+X 48 ms, Ctrl+Z 32 to 40 ms, zoom key 48 to 56 ms at the median), so the G4 budgets of 32 ms for edits and zoom keys are not met yet. `e2e/ripple-feedback.spec.ts` checks that the clip after the cut is in its final place on the first frame drawn after Delete and after Undo, and the seam's opacity at 0, 120 and 240 ms with and without reduced motion.

## Input to paint at 1,000 clips

`e2e/timeline-performance.spec.ts` presses E, X, W, Shift+X, Ctrl+= and Ctrl+- and starts a trim drag on `timelineWorkload(1000)` at a working zoom, six rounds, and counts the last five. Every input is asserted to take effect on the timeline (click selection before X and Shift+X, the drawn clips changing on each edit and coming back on Undo, visible readout and held clip on trim drag start, and scale change on Ctrl+= and Ctrl+-). Click selection's zero-forced-layout press at 1,000 clips is gated separately in `e2e/timeline-fit.spec.ts`.

Input to paint runs from the input's event timestamp to a message posted from the first animation frame after the input's own change: a clip box added, removed or moved for an edit, the scale on the grid for a zoom key, and the held clip's geometry (`data-held` and `transform`) for trim drag start. It ends once that frame's style, layout and paint are done. The gate is on the median of the five presses. Event Timing's duration for each key is logged beside it and not gated (see [Gating on the painted frame](#gating-on-the-painted-frame)). Dropped frames are refreshes in the next 600 ms that drew nothing new, against the median frame interval; a stall is two or more missed refreshes in a row. With the GPU (`CUTROOM_E2E_GPU=1`) the budgets are 32 ms for E, X, W and drag start and 40 ms for Shift+X and the zoom keys.

December 4, 2026, before the gate moved to the painted frame, so key times here are Event Timing durations: headless Chromium at 1720x1050, three interleaved runs per build, one-minute load 2.4 to 4.2 for the keys. The CI column covers runs of this branch on the GitHub software runner (Shift+X measured 80 ms on one run and 112 ms on another), with the range of the five presses in brackets. Trim drag start (`pointermove` to first changed clip geometry, `requestAnimationFrame` presentation proxy) was measured after switching off `pointerdown`:

| Input                 |              GPU, main | GPU, this change |         Software, main |  Software, this change |                                            CI |
| --------------------- | ---------------------: | ---------------: | ---------------------: | ---------------------: | --------------------------------------------: |
| Shift+X ripple delete | 32 to 40 ms, 0 dropped | 32 ms, 0 dropped |  56 ms, 0 to 1 dropped |  56 ms, 0 to 1 dropped | 80 to 112 ms (72 to 112), 6 dropped (4 to 10) |
| Ctrl+= zoom           | 24 to 32 ms, 0 dropped | 24 ms, 0 dropped | 32 to 40 ms, 0 dropped | 32 to 40 ms, 0 dropped |                   48 ms (48 to 56), 0 dropped |
| Ctrl+- zoom           |       24 ms, 0 dropped | 24 ms, 0 dropped | 32 to 40 ms, 0 dropped | 32 to 40 ms, 0 dropped |                   48 ms (40 to 64), 0 dropped |
| Trim drag start       |                    n/a | 30 ms, 0 dropped |                    n/a |       31 ms, 0 dropped |                                           n/a |

Because trim previews coalesce `pointermove` into `requestAnimationFrame`, the `requestAnimationFrame` presentation proxy includes up to one frame before the preview draws plus one frame until the next animation-frame callback (~30 ms at 60 Hz even with zero dropped frames), which is why it sits above the plan's 16 ms drag-start target. CI renders in software on a slower machine and its single dropped frames swing between runs of the same code, so without the GPU the gate sets CI software ceilings on paint and stalls (logging every dropped frame): E, X, W and Shift+X 136 ms and at most 5 stalls, the zoom keys 64 ms and 0 stalls, and trim drag start 48 ms and 1 stall. With the GPU the four edits allow 3 stalls and drag start none.

The software stall ceiling comes from CI. Main's Shift+X had a median of 3 stalls in each of its six performance runs from December 6 to 8, with single presses from 1 to 4. In both attempts of this gate's first CI run, W had a median of 4 (presses 3 to 6, then 3 to 4), E and X had a median of 3, and E's presses reached 5. That run changed only the test, so these are main's edits. A ceiling of 3 sat on the typical value and failed W twice. A ceiling of 5 is one above the highest median seen. A regression that redraws the whole timeline stalls far more than that. The runner, not this change, sets Shift+X's number: the 400 and 500 clip ripple gates above measured the first frame after a ripple at 61 to 96 ms on main's CI run and 55 to 105 ms on this change's.

Trim drag start began with a ceiling of 0 stalls and failed main twice in its first 14 performance runs (December 8 to 9, 2026, `ff376445` through `64cd9ef9`). Across those 70 presses, 46 drew every refresh, 23 stalled once and 1 stalled twice, with the same share of single stalls in the first runs as in the last, so nothing regressed: a drag start on the software runner stalls once about a third of the time, and three of five presses do so often enough to fail a 0 ceiling. The ceiling is now 1, which no run's median exceeded. A redraw of the whole timeline on drag start stalls far more than once, and its 48 ms paint ceiling still holds. The zoom keys stayed at 0 stalls in every run's median, with single presses stalling once three times in 70.

### Gating on the painted frame

Event Timing rounds a key's time to the next paint to the nearest 8 ms, so 29 ms and 35 ms both read 32. A press painted 34 ms after the key, against a 32 ms budget, is the second or third 60 Hz frame after a discrete press, depending on where in the frame the key arrived, and those buckets cannot resolve the difference. The gate therefore uses the painted frame, measured to a tenth of a millisecond, and logs Event Timing only for information. E, X, W and drag start keep their 32 ms budgets. Shift+X and Ctrl+= measured 34 ms and 28 to 39 ms at the median in review 6, so they and Ctrl+- are budgeted at 40 ms; past 50 ms, three frames, they are worth reopening.

December 8, 2026, headless Chromium at 1720x1050, `timelineWorkload(1000)` at the working zoom, five counted presses per run, one-minute load under 3. Median and range of the five, ms:

| Input         |   GPU, run 1: paint |   GPU, run 2: paint | GPU: Event Timing medians | Software: paint | Budget, GPU / CI |
| ------------- | ------------------: | ------------------: | ------------------------: | --------------: | ---------------: |
| E razor       |   22.6 (16 to 26.1) | 20.2 (15.2 to 27.9) |                    24, 32 |            20.7 |         32 / 136 |
| X lift        | 24.5 (19.8 to 28.5) |   21.2 (17 to 22.9) |                    24, 24 |            23.2 |         32 / 136 |
| W ripple trim | 22.8 (21.4 to 23.9) |   23.9 (22.2 to 29) |                    32, 32 |            26.6 |         32 / 136 |
| Shift+X       |   34 (29.5 to 37.1) | 30.9 (25.7 to 43.1) |                    24, 32 |            27.9 |         40 / 136 |
| Ctrl+=        | 26.6 (25.7 to 30.2) | 30.1 (26.2 to 64.1) |                    40, 40 |            29.3 |          40 / 64 |
| Ctrl+-        | 22.2 (17.3 to 24.4) | 22.5 (20.3 to 28.9) |                    32, 24 |            34.3 |          40 / 64 |
| Drag start    |   23.3 (18 to 30.1) | 26.9 (20.2 to 28.5) |                       n/a |            38.7 |          32 / 48 |

The painted frame ends only on the input's own change. An earlier version that ended on any change under the timeline read one Ctrl+= press at 2 ms, because an unrelated change landed first.

### Ripple keys before the viewer

A ripple used to finish two extra jobs before the frame that shows it. The engine checked that every clip it moved still fit inside its source, about 3.4 ms at 1,000 clips, although sliding a clip slides its source with it. The viewer also drew the edit's picture in the same frame, and that GPU work held back the timeline's paint. Now the source check covers only clips whose span of source changed, and the viewer draws an edit once the timeline has shown it, one frame later.

December 7, 2026, headless Chromium with the GPU at 1720x1050, `timelineWorkload(1000)` at the working zoom, six interleaved blocks of five presses per build (30 each), one-minute load 1.5 to 4.6. Input to paint is the Event Timing duration in 8 ms steps; handler is its processing time:

| Key     | main: median, p95, max | this change: median, p95, max | Presses at 32 ms or less | Handler median | Dropped frames |
| ------- | ---------------------: | ----------------------------: | -----------------------: | -------------: | -------------: |
| W       |          32, 48, 48 ms |                 32, 40, 40 ms |            18 → 26 of 30 |  12.4 → 8.4 ms |          0 → 0 |
| Shift+X |          32, 40, 40 ms |                 24, 40, 48 ms |            26 → 23 of 30 |  11.8 → 9.7 ms |          4 → 0 |

With 1.6x CPU throttling as a stand-in for a busy machine, four blocks of five: W 48 → 40 ms and Shift+X 48 → 32 ms at the median, so W still misses 32 ms there. The rest of a ripple's frame is spread over the visible clip boxes' style, layout and paint, the GPU raster of the lanes, and a dozen passes over every clip that each take under a millisecond.

## Edit bursts at 1,000 clips

The scale workflow schedules ten Shift+Right then W pairs, ten Undo presses, and ten Redo presses. The test runner schedules each burst at 120 ms intervals. Chromium receives real keyboard events while earlier edits are still processing. The test rejects a run if the runner misses a whole input interval. Each burst must record ten keydowns and ten successful write responses. It checks the saved history, clip durations, playhead and exact numbered frame in the viewer. Undo and Redo must restore the composition byte for byte.

Then it presses Shift+Right, E, and Ctrl+Z 250 ms later, fifteen times, as an owner taking back misplaced razors. On a real 1,000-clip project a razor took 400 to 1,400 ms to save, longer than this fixture, so the test holds each razor's save for 700 ms. Every razor and every Undo must answer 200, and the composition must end byte for byte where it started. Before the fix, 3 or 4 of the 15 Undo presses were refused with "The next history action changed" and 5 or 6 razors were refused as "An agent changed those clips first", with no agent present.

On a real 1,000-clip project each Undo took about 300 ms on the server, more than the 120 ms between presses, so the test holds each Undo and Redo answer for 300 ms and presses queue up behind it. A selected clip past the trims is drawn as an element, so the test records its start as the timeline shows it and times each key to the position its step puts that clip at. Every key must show within 400 ms. Before the fix a press showed only when the press before it was answered: the tenth Undo took 2.5 to 3.6 s to show, and now every key shows within 40 ms.

Undo and Redo each allow at most five timeline GETs and five history GETs from the editing tab. The replay responses already carry both, and a burst can still cause some coalesced file-event reads. The test observes requests through the final picture and a 500 ms grace period for those events. It logs dispatch jitter, delay to the browser's keydown handler, and time from keydown to the last write response. Those timings describe input and save behavior. The numbered picture is a separate correctness check.

In matched local Chromium 155 runs with GPU playback on and off, the build before #491 (`5a530bf5`) made five to seven requests per endpoint during each replay burst. Main (`dcfb5a20`) made zero to two. Earlier runs of the numbered fixture reached five requests after the duplicate-read fix, so the gate allows that variation.

The viewer waits for queued timeline saves before starting another preview refresh. In a local Chromium 155 pair with GPU footage playback off, the control started a replacement request before the ten W trims finished. With the wait, the first replacement request started after the last response. Time from the last key to that response fell from 1,306 to 411 ms. The numbered picture was verified 3,619 and 2,952 ms after the last key respectively. Both runs saved all 30 edits and restored the exact HTML on Undo and Redo. These are individual samples.

To run both playback modes against the production build, use a fresh local test directory.

```sh
bun run build
CUTROOM_E2E_DIR=$(mktemp -d) bunx playwright test e2e/scale-performance.spec.ts -g '1,000 clips at 60 fps' --reporter=list --retries=0
```

## Agent edits during playback

An agent's ripple during playback reloads the preview behind the playing one. At 1,000 clips the replacement spends about 250 ms parsing its 2,000 media elements and another 330 ms starting the runtime, in one task on the renderer the playing preview shares, so the playing preview could not post its clock. The playhead and GPU picture held their frame until it did. They now play on from the last clock message for up to a second; the clock lands where 1x predicts afterwards (about 20 frames after a 340 ms gap).

Longest gap between timecode changes in the five seconds after the agent's reply, read on every animation frame in headless Chromium with the GPU, eight ripples per row:

| Clips | Before (ms) | After (ms) | Playback without an edit (ms) |
| ----- | ----------- | ---------- | ----------------------------- |
| 100   | 60 to 101   | 42 to 80   | 47 to 73                      |
| 1,000 | 218 to 268  | 65 to 133  | 100 to 117                    |

Under heavier load the same freeze was 340 to 560 ms before. No sample showed a picture of the clip the agent removed.

Without a GPU the replacement also competes with the playing preview and the editor for the CPU, which can freeze any one edit for several hundred milliseconds whatever the clock does. Three ripples per run, two runs each, longest gap per ripple:

| Chromium           | Main (ms)  | Branch (ms)                     |
| ------------------ | ---------- | ------------------------------- |
| GPU                | 217 to 694 | 59 to 119                       |
| Four cores, no GPU | 582 to 946 | 224 to 941, best of three ≤ 290 |
| CI, no GPU         |            | 283 to 397                      |

`e2e/scale-performance.spec.ts` ripples three clips four seconds ahead of the playhead at 1,000 clips. It requires the shortest of the three freezes under 450 ms, which main never met without a GPU, and none over 1.5 s.

Stop during such a gap used to settle on the last clock message, 18 to 23 frames behind the picture when K came 300 ms into a gap. It now reads the clock at the press and settles on the frame on screen or the one after.

The replacement and the playing preview share one renderer process, because Chromium groups sandboxed frames of one site together. With `--enable-features=IsolateSandboxedIframes:grouping/per-document`, the replacement gets its own process and even main's clock freezes only 84 to 185 ms on the GPU and 205 to 348 ms on four cores without one. That switch reaches the desktop app and the test browser but not Cutroom in another browser; it is not applied yet.

## New titles at 1,000 clips

Alt+Shift+T used to reload the preview, because the runtime found a title's fade only when a document loaded. At 1,000 clips that reload took two to three seconds after the server's 0.7-second timing snapshot. The title now goes into the open document, and the runtime finds its fade the way it does after a scene swap.

Time from the key to the first changed pixels of the title's corner, read from screenshots in headless Chromium on the GPU, five titles per row on the scale fixture:

| Clips | Before (main)  | After                        |
| ----- | -------------- | ---------------------------- |
| 100   | 1.38 to 1.59 s | 0.22 to 0.57 s (four titles) |
| 1,000 | 3.56 to 4.56 s | 1.11 to 1.47 s               |

A title that needs a new track still reloads, because the track's stylesheet changes, and so does the first title in a document with none, because the title stylesheet arrives with it. One of the five 100-clip titles did (1.57 s) and is left out above. At 1,000 clips the compiler's timing snapshot can dominate the wait. Both paused viewers now give the timing update five seconds before falling back to a fresh document. The pipeline previously abandoned the update after two seconds, even when it could finish sooner than a reload. `e2e/scale-performance.spec.ts` requires all three titles at 1,000 clips to draw in the open document within 6 s apiece. `e2e/add-title.spec.ts` checks that a title added in place has the same opacity as a fresh load at eight frames through its fade.

## Trim preview

A trim drag reads no layout after its press and draws once per animation frame. On December 4, 2026, a trace of 60 pointer moves trimming a clip at 1,000 clips, headless Chromium on the GPU, counted layout-reading calls (`getBoundingClientRect`, `offsetWidth` and the like) made while a pointermove was dispatched, and style or layout work inside that dispatch:

|                                           |                  Main |      This change |
| ----------------------------------------- | --------------------: | ---------------: |
| Layout reads during pointermove           |                   420 |                0 |
| Forced style or layout inside pointermove | 2 (one 6.4 ms layout) |                0 |
| Pointermove dispatch, median and longest  |       5.0 ms, 10.9 ms | 0.16 ms, 0.38 ms |

The work a move asks for now runs in the next animation frame, once per frame. G3's trim count of editor layouts fell from 42 to 44 to 9.

The 400-clip roll check sends 540 pointer updates over 180 displayed frames per run, with all clips mounted at Fit. Each run must send more than ten seeks, send no more seeks than displayed frames, and keep at most one seek in flight. These assertions gate seek coalescing independently of runner speed.

Frame pacing uses three fresh page loads and the median of their per-run p95 callback gaps, with a 75 ms ceiling. The clock is `performance.now()` at callback entry, so delays before a callback runs remain visible. This roll-specific check complements the zoom and ripple-delete budgets above. One slow run can pass; p95 at or above 75 ms in two of three runs fails. `CUTROOM_PERF_RUNS` also controls this run count. Logs, the `trim-frame-times.json` attachment, and `CUTROOM_TRIM_PERF_DIR/400-trim.json` retain the individual runs.

On November 11, 2026, the rebased trim build ran in installed Chromium 155 at 1720x1050. The contention case pinned the browser, server, and two busy workers to the same four logical CPUs. These are local scheduling measurements, not a reproduction of Chromium 158 on GitHub's runner.

| Condition                   | Per-run p95 callback gaps | Median p95 | Seeks per run | Maximum pending |
| --------------------------- | ------------------------- | ---------- | ------------- | --------------- |
| Shared host                 | 27.1, 26.0, 22.3 ms       | 26.0 ms    | 60, 59, 56    | 1               |
| Four CPUs, two busy workers | 50.9, 58.7, 51.9 ms       | 51.9 ms    | 53, 54, 55    | 1               |

The previous single-run ceiling of less than 50 ms would reject all three contention measurements despite bounded seeks. [CI job `130688607437`](https://github.com/AksharP5/cutroom/actions/runs/43068171313/job/130688607437) likewise reported exactly 50 ms with 51 seeks and one pending request. The 75 ms ceiling leaves 23.1 ms above the measured contention median while retaining a repeated pacing gate. It does not promise 60 fps or tolerate consistently slower execution without limit.

A temporary negative control removed the seek queue's in-flight guard. The roll reached three pending seeks and failed the one-pending assertion, even with p95 at 34.2 ms. The guard was restored before final validation. Frame pacing alone cannot detect that backlog; the functional seek assertions remain the gate on every run.

The frame-accuracy fixture encodes source frame numbers in binary `drawbox` squares. It needs neither `drawtext` nor a system font; CI's static FFmpeg 7.0.2 (from the `b6.1.1` release of ffmpeg-static) reports `No such filter: 'drawtext'`. Local FFmpeg 9.0.2 marks `drawbox` with timeline support, and the browser cases generate and decode the fixture without text.

## Position preview

The preview observes only the selected clip with a non-zero Position, after seek/pause and at most three times per second during playback. Seek observations coalesce to one per animation frame after the latest picture settles. A paused video is observed through its displayed canvas, since the bridge hides its native surface. The observer reads styles without inserting a DOM probe. With nothing selected it does not inspect clip styles or run an observation timer. Position commits do not compile or render a test document.

A 500-clip real-media project, including a selected title with Position X = 40 px, played for 2.5 seconds per run. Three runs per condition compared production builds of `71bccbb` and this change in installed Chromium 155 at 1720×1050. Values below are medians of each run's frame-gap percentiles, in milliseconds.

| Selection        | Before p50 | After p50 | Before p95 | After p95 |
| ---------------- | ---------: | --------: | ---------: | --------: |
| None             |       16.7 |      16.7 |       16.7 |      16.7 |
| Positioned title |       16.7 |      16.7 |       16.8 |      16.8 |

No playback timing increase was measured in these runs. The unselected condition emitted zero observations in every run; the selected title was checked at the capped rate. These supplied-rAF-timestamp percentiles hid alternating 30 ms observer stalls in review, so they are no longer the gate. [Paired measurements](https://github.com/AksharP5/cutroom/blob/pr-assets/inspector-position/position-playback.json) retain the build, browser and observation counts. This checks the observed playback cost on this host, rather than promising a universal zero-cost guarantee.

A GSAP x/y slide-in title with Position 40 px right and 10 px up retained its offset during playback and repeated seeks. FFmpeg-decoded MP4 frames 3, 15 and 45 matched the preview's video and title bounds within one pixel. [Decoded positions](https://github.com/AksharP5/cutroom/blob/pr-assets/inspector-position/position.json) retain the baseline, preview and export bounds. A separate hands-on drag/play/export check matched all four title edges exactly at frames 0, 30 and 90.

The performance test now collects `cutroom:position-observation` measures from the isolated preview and requires the median of three per-run maximum observation durations to stay below 5 ms. Nothing selected must produce zero measures. During playback it also counts callback-entry gaps above 2.5 times the measured display interval (frames that missed two or more refreshes), with and without the Position-edited title, in six pairs that alternate which condition goes first. In each pair, the selected run's share of those frames minus the unselected run's is the added rate. At most three of the six pairs may add four percentage points or more. Gaps above 1.5 intervals stay in the attachment. Scrubbing is judged differently, as described below. The direct observer budget catches repeated costly checks that a frame percentile can hide. Like #63, it tolerates one isolated slow run and retains every outlier. `position-observation.json` records each duration and callback gap, and `CUTROOM_POSITION_TIMING_OUT` saves that attachment locally.

On November 11, 2026, installed Chromium 155 on the same 500-clip workload measured a maximum observer duration of 0.9 ms in both playback and scrubbing. All six unselected runs produced zero observations. Playback had two late callbacks in each run, with either selection; scrubbing had 2/4/2 without selection and 1/2/2 with the positioned title. A temporary local change stalled alternate observations for 30 ms. The new per-observation gate failed at 30.4 ms; the injected change was removed. These local results establish that the gate catches that regression, not that every host has the same timings.

Playback used three pairs, always unselected first, and compared median per-run late-frame rates until November 15, 2026. It failed CI twice with no Position change, at 5.6 and 5.7 points. In 60 CI performance jobs before the change, selecting the title added 0.26 late frames per 2.5-second run on average (7.55 to 7.81, about 0.2 points), and Position work totalled about 3 ms per run. One run alone ranged from 2 to 34 late frames, so a median of three passed that swing through: the difference ranged from -1.9 to +5.7 points. After the change, 20 runs across four CI runners ranged from -2.5 to +2.1 points (median +0.1). A temporary local bridge change that stalled 30 ms on every twelfth frame while a clip was observed during playback, outside the measured spans, failed the pooled gate at 6.6 and 7.3 points.

That gate started failing CI again after GPU footage playback became the default (#344, November 21, 2026). CI's Chromium renders in software, and with nothing selected the share of playback frames past 1.5 intervals rose from 3% to 7% to between 20% and 55%. Most frames now sit near that threshold, so a few milliseconds of runner noise flips them. In 31 CI performance jobs from November 21 to December 1, the selected-minus-unselected difference ranged from -6.4 to +8.4 points, It failed `main` once at 5.8 points, and failed two unrelated pull requests at 8.4 and 6.4 points on both the run and its rerun. Their observation counts, box reads and Position work matched passing runs.

Playback now counts frames past 2.5 intervals instead. On December 1, 2026, 14 local runs pinned to four cores with software rendering, as on CI, across `main` and two pull requests' bases put about 3% of unselected frames past 2.5 intervals and 34% past 1.5. The added share ranged from -1.0 to +2.0 points at 2.5 intervals and from -2.2 to +5.4 at 1.5. `CUTROOM_POSITION_PLAYBACK_STALL_MS` stalls the preview on every twelfth frame while Position observes the title, outside the measured spans. At 30 ms it added 4.7 and 7.4 points at 2.5 intervals, failing the gate, and 6.3 and 6.8 at 1.5, inside the earlier noise. A 15 ms stall added 2.7 and 2.9 points and passed both versions.

That pooled rate still failed CI on unrelated pull requests, at 4.7 and 5.8 points. In 94 CI performance jobs from December 2 to 3, 2026, the noise came from the start of each run, not from runner jitter. On runners with few hitches, the first four playback runs averaged 7.3, 8.6, 8.6 and 4.4 hitches, and later runs 2.5 to 3.1. Pairs alternate which condition goes first, so the first two selected runs land in the slowest part of that warm-up. Of 67 pairs that added four points or more, 56 were one of the first two. The gate now fails only when at least four of the six pairs add four points or more. In those 94 jobs no run had more than three such pairs, while comparing the upper median of the six differences would still have failed two.

On December 4, 2026, ten local runs with software rendering, as on CI, passed with at most one such pair, and the pooled difference ranged from -0.4 to +1.7 points. Five interleaved runs with `CUTROOM_POSITION_PLAYBACK_STALL_MS=30` failed with all six pairs between 4.5 and 7.7 points.

Scrubbing used the same late-frame comparison until November 14, 2026. It failed on `main` three times with no Position change and passed on rerun. In 59 CI performance jobs, the late-frame rate with nothing selected ranged from 2% to 39% between runners, because the runtime's own work per scrubbed frame sits near the 1.5-interval threshold. The selected-minus-unselected difference ranged from -6.2 to +13.1 points against a 5-point limit. With a 3 ms stall injected into every outline read, that gate failed one local run in two.

Scrubbing now runs five pairs of 90 ruler steps, alternating which condition goes first, and gates on two measured quantities:

- Position work per scrub step: the selected run's observation and outline-read durations summed and divided by 90, median of five runs, below 2 ms. This catches reads that each stay under the 5 ms per-read budget but add up on every seek.
- Editor CPU ratio: the editor main thread's CPU time (`ThreadTime` from Chromium's `Performance.getMetrics`) over the scrub with the title selected, divided by the paired unselected scrub, median of five pairs, below 1.3. CPU time does not grow when a busy runner deschedules the browser. This catches the editor's own cost of following the selected clip, such as handling each warning, at roughly 4 ms per step and above on this workload. The sandboxed preview runs in another process, where the runtime uses about 50 ms of CPU per step; Position work there is too small to see against that, which is why it is measured directly.

Scrub late-frame counts stay in the attachment but no longer gate. Local results on November 14, 2026, installed Chromium at 1720×1050:

| Condition                        | Position ms per step | Editor CPU ratio | Result |
| -------------------------------- | -------------------: | ---------------: | ------ |
| Idle, three runs                 |         0.53 to 0.59 |     1.04 to 1.14 | pass   |
| 24 busy loops on 16 cores, three |         0.56 to 0.95 |     0.98 to 1.12 | pass   |
| 3 ms stall in each outline read  |                 3.56 |             1.07 | fail   |
| 3 ms stall in each observation   |                 3.59 |             1.10 | fail   |
| 6 ms stall handling each warning |                 0.60 |             1.46 | fail   |
| 4 ms stall handling each warning |                 0.54 |             1.42 | fail   |

Four CI runs of this change on GitHub's runners, whose scrub late-frame rates with nothing selected ranged from 18% to 39%, measured 0.54 to 0.67 ms per step and CPU ratios of 1.09 to 1.11.

The stalls are `CUTROOM_POSITION_READ_STALL_MS`, `CUTROOM_POSITION_OBSERVATION_STALL_MS` and `CUTROOM_POSITION_EDITOR_STALL_MS`; `CUTROOM_POSITION_PLAYBACK_STALL_MS` is playback's. In those four stalled runs the old late-frame difference was 4.5, -1.7, -3.0 and 0.0 points, all inside its limit.

### Track heights

On November 11, 2026 the production build resized the top title track from 56 to 146 px and back on the same 400-clip real-media workload, at Fit, 1720x1050 and DPR 1. Bun 1.4.4 drove system Chromium 155.0.8059.84 with SwiftShader, muted. The pointer source requested 180 native moves at 60 Hz. Frames use callback-entry `performance.now()`, and a late interval exceeds 20 ms. The machine was shared.

| Height drag                    | Frame p50 |     p95 |   Worst | Late intervals | Long tasks | Individual clip style writes | Canvas reallocations |
| ------------------------------ | --------: | ------: | ------: | -------------: | ---------: | ---------------------------: | -------------------: |
| Without tracing, separate pass |   16.7 ms | 16.8 ms | 16.9 ms |        0 / 179 |          0 |                            0 |     Not instrumented |
| With a Chromium timeline trace |   18.3 ms | 20.4 ms | 23.3 ms |       25 / 226 |          0 |                            0 |                    0 |

The untraced pass delivered all 180 moves in 3.002 seconds. In the traced run, each of 180 style passes touched 35 elements, rather than the 400 clips. Total style work was 69.7 ms, about 0.39 ms per pass. Pointer moves update the row containers and redraw the shared media canvas once per animation frame. Exact filmstrip requests wait until resizing rests. Browser tests check actual filmstrip and waveform pixels at DPR 1 and 2, including Compact and manually enlarged filmstrips.

The same `bun run test:perf` invocation passed all five performance tests, including the existing three-run 400/500-clip zoom and ripple budgets. Frame times across the three runs were:

| Clips | Key zoom p95 |   Worst | Ripple delete p95 |   Worst |
| ----: | -----------: | ------: | ----------------: | ------: |
|   400 |      23.0 ms | 71.8 ms |           32.5 ms | 60.9 ms |
|   500 |      20.5 ms | 72.7 ms |           42.4 ms | 64.9 ms |

The screenshot and raw timing evidence is on the `pr-assets` branch under `track-heights/`.

## Selection on the picture

The bridge caches the selected clip's element and last posted box. Seek, pause, paint, Position edits, resize and changes to that clip or its ancestors invalidate the box. Reads coalesce into one animation-frame callback, after the draft's style writes. Unchanged attribute assignments do not invalidate it. GSAP and script motion invalidate through DOM mutations; CSS animations on the clip, its children or ancestors keep frame tracking only while running. Nothing is read with no clip selected. The editor places the outline with transforms outside React.

A press costs one `elementsFromPoint` in the preview and style reads for elements under the pointer. A pointer moving over a stopped picture costs the same, with one request in flight at a time, and a press at the point being asked takes that answer; a playing picture is never asked. Only a hit test temporarily enables pointer events on visible elements whose computed value is `none`. It restores the exact inline values in `finally`. Captures never request hits. Selection immediately reuses the hit's box, before React renders the inspector.

`bun run test:perf` collects `cutroom:clip-box` and `cutroom:position-observation` separately on the 500-clip real-media workload. The median per-run maximum stays below 5 ms for each measurement across six selected playback and five selected scrub runs. Raw durations, overall maxima and per-run maxima remain in `position-observation.json`. `CUTROOM_POSITION_TIMING_OUT` saves it locally. Static selected playback may make at most six geometry reads per run. The preview also records the elapsed observation window, including play and stop, and checks the selected title's reads per second. The six-run median must stay below four reads a second, and each run must stay between two and five. The bridge polls every 350 ms and also checks when transport changes. Unselected runs must make no reads. Each playback pair compares the share of frames that missed at least two refreshes, with and without a selected title. At most three of the six differences may reach four percentage points. The attachment keeps the paired differences and both pooled rates for diagnosis.

Four CI failure traces included a playback window with 11 observations against the old limit of 10. Their callback windows lasted 3.25 to 3.76 seconds, or about 2.93 to 3.38 reads a second. The trace estimates use the sum of recorded frame gaps. The revised test measures the full window directly. [Example CI failure trace](https://github.com/AksharP5/cutroom/actions/runs/44878138761).

The picture-paint gate measures native pointer-down `timeStamp` to a task after the outline update's next animation frame, including that rendering opportunity. It makes twenty alternating video/title clicks in each of three fresh loads, after drawn clip bodies and a 4.5-second media warm-up. The median first click must paint within 67 ms, four frames at 60 Hz. At least 95% of all 60 clicks still get 50 ms, and every click has a 150 ms ceiling. In 50 CI job attempts, the cold median ranged from 22.9 to 51.8 ms, and the slowest individual click was 69.9 ms. Only two attempts missed the old 50 ms cold median, at 51.4 and 51.8 ms. Both had only two late clicks out of 60 and stayed inside the existing percentile and maximum limits. [51.4 ms failure](https://github.com/AksharP5/cutroom/actions/runs/44888260090), [51.8 ms failure](https://github.com/AksharP5/cutroom/actions/runs/44891046683).

CI Chromium 158 with SwiftShader measured 35.2 ms against the previous 33 ms ceiling. That two-frame ceiling was too close to normal runner variation. The gate runs without Playwright's trace and checks the inspector only after each paint is stamped. A trace snapshots the whole 500-clip page after every click and check, and a role locator walks it too, both on the editor's main thread. Under 4x CPU throttling those snapshots took about 25 ms per click, often between the outline's frame and the task that stamps its paint, so the gate timed the test harness along with the selection. CI failed at 50.8, 52.2 and 54.6 ms while the same commit's twin run passed. `picture-selection-paint.json` and `CUTROOM_PICTURE_TIMING_OUT` retain every pointer, outline and after-paint timestamp, cold click and bridge hit cost. This includes a rendering opportunity, not physical display scan-out.

The preview tests can inject these costs:

- `CUTROOM_POSITION_READ_STALL_MS=10` stalls the selected title's geometry read.
- `CUTROOM_POSITION_OBSERVATION_STALL_MS=10` stalls the selected title's computed-style read.
- `CUTROOM_POSITION_PLAYBACK_STALL_MS=30` blocks the preview's main thread every twelfth animation frame while Position is observing a clip.
- `CUTROOM_PICTURE_HIT_STALL_MS=60` stalls `elementsFromPoint`. This replaces the old 40 ms control so it clearly exceeds the 50 ms paint budget.

On November 16, 2026, main `3e3c0d3` and this measurement ran on the same production build, installed Chromium 155 headless at 1720x1050, five sessions of three loads each:

| Measurement                | Session medians, unthrottled |   Load maxima, unthrottled | Session medians, 4x CPU throttle |
| -------------------------- | ---------------------------: | -------------------------: | -------------------------------: |
| With trace and early check |              35.9 to 41.7 ms | 31.5 to 59.8 ms, 3 over 50 |                    125 to 139 ms |
| Without                    |              28.1 to 30.6 ms |            28.0 to 32.6 ms |                     94 to 120 ms |

The 60 ms hit stall still fails it, at 121 ms.

Run either gate with `bun run test:perf --grep 'Position observation'` or `bun run test:perf --grep 'picture selection paints'`.

The round-three comparison uses installed Chromium 155.0.8059.84, SwiftShader and a 1720×1050 viewport. No software or browsers were downloaded. The before control restores the bridge and observation test from `a44fdb7` on the same rebased UI, keeping #79's timeline title labels in both conditions. Each uses the same 500-clip project shape, three fresh runs per selected/unselected playback/scrub condition.

| Selected condition | Before geometry reads | After geometry reads | Before Position / outline | After Position / outline |
| ------------------ | --------------------: | -------------------: | ------------------------: | -----------------------: |
| Playback           |         162, 162, 163 |              3, 3, 3 |              0.2 / 1.2 ms |             0.6 / 1.0 ms |
| Scrub              |            95, 95, 95 |           92, 92, 92 |              0.2 / 1.1 ms |             0.4 / 0.9 ms |

Each cost is the median of three per-run maxima. Reads are per fresh load; playback lasts 2.5 seconds. The before control restores the `a44fdb7` bridge and observation test on the same rebased UI. Both conditions share CPUs 0–7 with two busy workers. No unselected run makes a Position or outline read.

| Full performance session | Position playback / scrub | Outline playback / scrub |        Paint maxima | Median paint | Result     |
| ------------------------ | ------------------------: | -----------------------: | ------------------: | -----------: | ---------- |
| 1                        |              0.6 / 0.4 ms |             1.0 / 0.9 ms | 29.5, 30.7, 29.3 ms |      29.5 ms | All 6 pass |
| 2                        |              0.5 / 0.4 ms |             0.9 / 0.9 ms | 25.8, 27.2, 25.4 ms |      25.8 ms | All 6 pass |
| 3                        |              0.4 / 0.4 ms |             1.1 / 0.9 ms | 30.1, 27.6, 37.0 ms |      30.1 ms | All 6 pass |

| Injected stall, same CPU condition |      Per-run maxima | Median maximum |    Gate | Result |
| ---------------------------------- | ------------------: | -------------: | ------: | ------ |
| 10 ms geometry read                | 11.7, 11.3, 10.9 ms |        11.3 ms |  < 5 ms | Fail   |
| 10 ms Position style read          | 10.3, 10.4, 10.8 ms |        10.4 ms |  < 5 ms | Fail   |
| 60 ms picture hit                  | 86.5, 88.8, 87.1 ms |        87.1 ms | ≤ 50 ms | Fail   |

### Dragging on the picture

A drag sends one `boxes` request when it starts, so a dragged clip can snap to the others drawn on the picture. It answers with every visible clip's box and costs the preview 0.6 to 1.1 ms on the 500-clip workload; the drag snaps to the frame alone until it arrives and never waits for it. Each pointer move then compares the box's three edges with a few dozen lines, with no further bridge requests. The safe-zone and grid layer is static and never redrawn during a drag.

`bun run test:perf --grep 'picture drag'` moves the full-frame talking head across the 500-clip workload in 30 steps, one per animation frame, each wider than a snap's hold. It times each move from its `pointermove` to a task after the frame in which the outline lands at the new place. The median of the three loads' median delays has a 67 ms budget. A separate 100 ms budget applies to the median first move and to at least 95% of all moves pooled across the three loads. Every move has a 300 ms ceiling so an isolated long stall still fails. Moves the browser coalesces into one outline update count once, from the earliest. `CUTROOM_PICTURE_DRAG_OUT` saves every sample and the per-load maxima.

On November 16, 2026 production builds of main (`8a21e4a`) and this change ran alternately, two sessions each of three fresh loads, on installed Chromium 155 headless with hardware ANGLE on the RTX 5060, at 1720x1050, muted:

| Build             | Move median, per load | Slowest move, per load | `boxes` request |
| ----------------- | --------------------: | ---------------------: | --------------: |
| main              |       26.7 to 27.1 ms |        55.5 to 61.5 ms |            none |
| snapping to clips |       27.0 to 27.5 ms |        52.0 to 67.3 ms |   0.6 to 1.1 ms |

The slowest move is the drag's first on both builds, and its spread is the same run-to-run noise. Picture selection paint in the same sessions: 33.2 and 35.2 ms on main, 30.7, 33.2 and 38.7 ms with this change, against its 50 ms gate.

## Paused timing edits

A saved timing-only edit can update an isolated, script-free preview in place while stopped. The compiler policy checks root and mounted source files before runtime injection, including template contents and hoisted fallback markup. Only the exact pinned GSAP library is exempt from the authored-script restriction. Authored timelines, handlers and other scripts always reload. Before a patch, the bridge compares the current live DOM with its last confirmed structure. It applies canonical timing to linked partners together, then confirms the decoded hold canvas through the existing seek/paint path.

Only approved, paused documents serialize refreshes, with one operation in flight and one latest pending invalidation. Scripted documents and playback use the ordinary reload path: each newer invalidation immediately replaces its superseded candidate. Scripted responses do no dependency fingerprinting or timing snapshot construction, contain no timing policy stamp, and make no eligibility request before inspection or painting. A deterministic HTTP regression test observes zero calls to both timing helpers for a scripted response and one each for an eligible response. Browser tests also assert zero timing/eligibility requests throughout scripted loads and bursts. A forged bridge hint can start an asynchronous authorization request, but cannot grant eligibility or serialize scripted reloads.

### Scripted fallback comparison

On November 14, 2026, production builds of main `1c0feeb` and implementation `be50283` ran on Bun 1.4.4 and installed Chromium 155.0.8059.84. Headless Chromium used hardware ANGLE on NVIDIA GeForce RTX 5060, verified through WebGL. The shared host was an Intel Core i5-14400F with 32 GB RAM, at 1720×1050 with audio muted. No packages, browsers or media were downloaded.

The interview has ten linked picture/sound cuts, four b-roll clips, music and four authored GSAP titles. It always takes the full reload path. Each block starts from an identical saved project/database/media snapshot in a fresh browser context, warms for 4.5 seconds and performs three one-frame Start edits, an eight-edit 4/s burst and an eight-edit 8/s burst. Blocks alternate which build runs first within each pair. Two unchanged batches supply twelve pairs, 36 single edits and twelve bursts per rate per build. The second batch was added because the first batch's 4/s difference was uncertain; both batches are included.

The metric is browser Enter keydown to confirmed saved picture, including save, watcher, compilation, decoded capture and paint. Burst settle starts at the last key. Every burst saved all eight edits, and the confirmed live document's timing had to equal the final canonical snapshot. It does not measure physical display scan-out. The selected interview title is offscreen at the parked frame, so this measures confirmed replacement, not a visible title transition. The separate budget below requires changed pixels.

| Interview operation                       |     Main |  Revised | Median change |
| ----------------------------------------- | -------: | -------: | ------------: |
| Single Start edit                         | 350.2 ms | 346.3 ms |         -1.1% |
| Eight edits at 4/s, settle after last key | 289.6 ms | 293.3 ms |         +1.3% |
| Eight edits at 8/s, settle after last key | 340.0 ms | 353.7 ms |         +4.0% |

These results remove the reviewed large burst penalty without establishing an interview speedup. The remaining median differences are smaller than one 60 Hz paint interval. Paired mean differences were -2.2, +15.7 and +9.6 ms. Bootstrap 95% intervals across the twelve paired block differences were -11.3 to +8.0, +3.4 to +29.3 and -17.4 to +34.8 ms respectively. The 4/s paired mean still leans slower; the raw results preserve that limitation rather than claiming exact equivalence. Observed burst ranges were 269.9 to 301.9 / 272.1 to 344.0 ms at 4/s and 249.7 to 382.9 / 280.3 to 458.2 ms at 8/s, main/revised. Actual median first-to-last key spans were about 1.75 seconds and 0.89 seconds.

Revised bursts completed eight navigations each, matching main's replacement behavior; one main 8/s sample completed seven because a candidate was superseded before navigation committed. Both builds saved all eight edits. Scripted pages made zero timing or eligibility requests. Alternating the bridge-only transformation on the same compiled interview HTML, 35 measured pairs after warm-up, gave 29.9 ms main and 29.5 ms revised, compared with the review's 27.8/33.1 ms regression.

Paired raw measurements include all 120 samples, paired differences, actual input cadence, navigation counts and bridge samples. Local drivers, complete event traces, logs and screenshots remain in `/home/akshar/.cache/cutroom-preview-r3-evidence/`.

### Visible live-path budget

`bun run test:perf` compares five live edits with five direct reloads on the same runner, alternating order on the identical plain 500-clip document. The control disables authorization in the parent and goes directly to reload. At frame zero, moving title-0's Start alternately hides and reveals it. Every sample asserts the expected visibility and different before/after PNG bytes before contributing to the budget. This replaces the earlier offscreen-title scenario.

Live median must be below 80% of reload median. This retains the relative budget that passed review, with margin for runner scheduling, instead of the old 600 ms absolute ceiling that failed in CI at 627 and 647 ms. It guards a material saving across machines; zero-work assertions separately guard scripted overhead shared by the comparison's two paths. With default Chromium SwiftShader and an injected 800 ms live request delay, the revised test failed at 1,188.8 ms live versus 916.1 ms reload, against a 732.9 ms limit. Visibility and changed-pixel checks passed before that expected latency failure.

The standalone hardware budget on final base `a3c7a6e` measured 417.3 ms live versus 900.9 ms direct reload, or 46.3% of reload time. The standard SwiftShader run measured 424.9/986.2 ms, or 43.1%. Each path had five samples, all with the expected visible title change and unequal PNGs. The control is the same revised build with parent authorization disabled, not a separate main build.

Full validation on `1c0feeb` passed 767 unit tests with five optional Electron/Whisper skips, and all 437 functional browser tests. An earlier partial browser run ended with SIGTERM after 72 passes; the complete unchanged rerun passed. Main advanced during the run. After rebasing onto `a3c7a6e`, types, 29 focused unit tests, six title/source/preview workflows and five repeated two-tab disk workflows passed. The disk assertion permits the required fail-closed reload when a shared pending compilation lacks eligibility proof, and verifies both tabs confirm canonical source-in. Its preceding MCP step still requires both live documents to remain.

All nine standalone performance checks passed in the repository's standard SwiftShader configuration, including the existing budgets. Hardware ANGLE passed seven of nine; the unchanged Position gates failed at +0.0698 added playback late-frame rate versus <0.05 and 88 ms selection paint versus ≤50 ms. A clean main `a3c7a6e` hardware comparison also failed selection at 132.8 ms; its Position observation case passed, with unselected/selected playback late-frame rates of 0.303/0.224 versus the revised run's 0.113/0.183. These unpaired diagnostic runs show substantial hardware timing variation and do not establish a Position regression or improvement. No existing limits changed. Both renderer configurations passed the new timing budget and repeated-edit resource checks on the revised build.

For context, the earlier five-run hardware comparison on main `6ea9beb` measured 835/420 ms for a plain 500-clip timing edit. That historical input used an offscreen title. Its interview result was 330/346 ms with full reloads. Earlier raw measurements remain labeled with their measured base; they are not the revised visible budget or the paired scripted table above.

The parity test retains its patched page and uses a second page for every fresh comparison. Tests cover rational 30000/1001 cut boundaries, linked source-in/rate and duration changes, titles, undo/redo, authored scripts, live DOM divergence, MCP/disk edits in two tabs, source races, refused saves and missing/failed/late acknowledgments. Burst tests hold the first real navigation behind a barrier until all eight saves complete: eligible documents have at most one active and one latest pending refresh; scripted documents replace the blocked candidate immediately. Both preserve every undo step. A shared pending compiler result can lack eligibility proof for one tab; the disk-edit check permits that safe reload and requires both tabs to confirm the final canonical source-in value. The preceding MCP edit still requires both documents to remain live.

The first timing edit can establish the managed stacking stylesheet and therefore reload. Nested compositions other than a swappable scene such as the captions, source/script/CSS changes and stacking changes also reload. Added, removed and otherwise changed clips and a changed composition length update in place, with the exceptions in the architecture notes. An unavailable fingerprint disables live timing without preventing full preview loading. A live attempt has two seconds within the existing fifteen-second preparation deadline; fallback does not extend it. The pinned HyperFrames runtime is unchanged.

### Edits right after a burst

On November 15, 2026 the interview above (seeking to frame 90, the title stylesheet established) took one W and its undo, twelve D presses on the music bed and a lift, one key every 140 ms, then waited a second and undid the lift. The time is browser keydown of that undo to confirmed picture, six fresh projects per build, headless Chromium on a shared machine.

| Build       | Median |          Range | Undo in place | Document kept through the burst |
| ----------- | -----: | -------------: | ------------: | ------------------------------: |
| main        | 575 ms | 215 to 1551 ms |        2 of 6 |                          0 of 6 |
| this change | 135 ms |   92 to 157 ms |        6 of 6 |                          6 of 6 |

Two things reloaded it on main. The runtime positions a clip it has not laid out on its next layout pass, at most three times a second, so in a burst that pass changed an added clip's style after the update had confirmed the document, and the next comparison refused it. And the viewer abandoned an update the page had started; the page finished it but refused the next one, and the reload it fell back to could come up ineligible for live updates. An update that adds clips now waits for that layout pass, which costs nothing when the last pass is older than a third of a second and up to a third of a second in a burst.

### Razor and ripple delete at 1,000 clips

On December 7, 2026 a 1,000-clip project (linked picture and sound pairs, a music bed under all of them, 22 titles) took 20 E presses and 20 Shift+X presses on a selected picture clip per build, interleaved between main and this change in one headless Chromium with hardware ANGLE, 1-minute load 1.5 to 1.7. The time is keydown to the viewer showing the edited revision's frame. Every press updated the document in place on both builds.

| Key     | Build       | Median |      Range | "Loading frame" shown |
| ------- | ----------- | -----: | ---------: | --------------------: |
| E       | main        | 777 ms | 730 to 879 |              20 of 20 |
| E       | this change | 364 ms | 346 to 847 |               2 of 20 |
| Shift+X | main        | 903 ms | 837 to 955 |              20 of 20 |
| Shift+X | this change | 396 ms | 367 to 426 |               0 of 20 |

On main both keys added clips the timing snapshot did not have: E's two halves, and the music bed's tail after a ripple delete through it. The server compiled the whole document for them, 400 to 540 ms at this size, before the page could update. A piece of a clip now takes its twin's compiled markup, and the timing request takes 30 to 50 ms. Shift+X also retimed every title after the cut, and refreshing their animations queried the document's animations and forced a layout once per title, about 80 ms for 22 titles; it now does each once, about 6 ms. The E samples that showed the label were the first press and one press that took 847 ms.

Each page-wide `getAnimations()` in the preview takes about 2.4 ms at 1,000 clips, whatever the page's state. An edit that recreates no title's animations took six in the bridge: one before its writes, one after them, one to remember title handles, and three in the title refresh, which had nothing to refresh. It now skips the refresh and reuses the second read for the title handles, so it takes two, about 10 ms less per update on review-8. That is below run-to-run noise in keypress-to-ready time, so `e2e/edit-work-performance.spec.ts` holds the count instead: a razor under no title at 1,000 clips reads twice, where main read six times.

A razor through a title still compiled the whole document, because the cut turns off the title's transition there: the left half's exit and the right half's entrance become None, so neither half matched the snapshot. On December 9, 2026, the 1,000-clip review project was measured on main with #743, #744 and #746 merged in, with and without this change. Each build took two E presses and two undos at a cut through title-1, then the same at a cut through title-7. Builds were interleaved, two rounds each, with the 1-minute load at 2.1 to 3.6. The time is keydown to the edited revision's frame, with the timing request's server time in brackets. A title piece is now matched without its settings and takes its own, and a kept title can change its settings when its words stay the same.

| Key         | Build       |         Median |          Range |
| ----------- | ----------- | -------------: | -------------: |
| E           | main        | 1,099 (668) ms | 1,022 to 1,240 |
| E           | this change |    526 (46) ms |     428 to 660 |
| Ctrl+Z on E | main        |   464 (218) ms |     386 to 693 |
| Ctrl+Z on E | this change |    315 (90) ms |     280 to 403 |

## Paused title edits

The paused timing operation also carries existing Cutroom titles' validated attributes and plain text. It confirms the saved revision after seeking and painting, as timing does. Source and dependency revisions, parent-held eligibility and the live DOM comparison still gate it. [The architecture](architecture.md#cutrooms-own-editor) describes the title contract and reload rules.

The title budget uses browser Enter to confirmed picture while toggling inspector Size between 64 and 96 pixels on a visible title, five samples per path after 4.5 seconds of warm-up. Each sample checks saved and computed size, changed PNG and expected document retention or replacement. The interview parks at frame 90; the 500-clip workload parks at frame zero with no title entrance. The interview repeats #117's ten linked picture/sound cuts, four b-roll clips, music and four titles, using Cutroom titles.

Main `34ae629` reloads for title edits. Its normal approved path verifies the update before falling back. The PR's direct-reload control disables timing approval in the parent. Main and implementation ran separately on a loaded shared machine; their comparison is descriptive. The same-build relative comparison alternates live and direct reload within each pair and is the CI gate. The implementation includes main `5731b98`'s moved-playhead handoff fix; these measurements leave the playhead parked during the save.

| Workload                      | Main 34ae629 normal path |  PR live | PR direct reload | Live / reload |
| ----------------------------- | -----------------------: | -------: | ---------------: | ------------: |
| Interview with Cutroom titles |                 361.6 ms | 135.5 ms |         379.6 ms |         35.7% |
| 500 clips with Cutroom titles |               1,139.4 ms | 513.3 ms |       1,081.6 ms |         47.5% |

Both new cases require the live median below 80% of direct reload. The original visible 500-clip timing case keeps its limit and method. No existing budget changed. Raw measurements retain every completed sample and outlier, earlier runs, validation and load snapshots. Local samples used one worker, Bun 1.4.4 and installed Chromium 155.0.8059.84, muted headless at 1720x1050 and DPR 1 with no renderer override. The owner was running a Rust build and browsers on the shared Intel Core i5-14400F with 32 GB RAM. These are loaded-machine measurements. The metric includes save, watcher, compilation, decoded hold and paint confirmation, not physical display scan-out.

For live-supported edits, byte-identical live/fresh PNG comparisons cover all inspector control families and None, Fade, Slide and Wipe at entrance, hold and exit frames, plus cut boundaries, multiline HTML-like words, fonts, plates, undo/redo and MCP edits in two tabs. Edits involving Scale reload because scaled font/motion and plate changes did not pass the pixel comparison. A fresh/fresh diagnostic also differed despite equal computed state and geometry. This does not relax any live-path PNG assertion. Scale regressions require canonical replacement for font, size, plate and words. Enabling motion without proven initial animation discovery also reloads.

The local full unit run passed 779 tests with five optional skips; the full functional run ran once with 445/448 passing. The scaled case became an explicit reload and the export/trim timeouts passed reruns. CI on `4599690` passed all 779 units, 449 functional tests and 11 performance cases before the final Scale restriction and main integration. On the integrated code, types, 56 focused units, 30 timing/title/gain workflows and both latency cases passed. The latest-main recheck passed 13 title/handoff workflows, including moved-playhead and playback continuity cases. The title/gain regression changes style, words, linked source timing and a fader in one operation, then retains the document for another title edit after a gain-only change. Final-head CI is linked in the PR.

## Bus lookups at 1,000 clips

The runtime checks every grouped media element's bus for a mute each time it syncs its media: when a timing update commits, and on playback ticks. Each check looked for a render-stamped bus with a selector over the whole document, then fell back to the author id. The live preview has no stamps, so every scan came back empty. On review-8, 478 grouped members and 2 buses, the 478 lookups took 9.7 ms in the preview frame. The lookup now walks the browser's live list of `hf-audio-group` elements, which takes 0.2 ms and finds the same bus for every member.

Measured on December 9, 2026 with a CPU profile of the preview frame. Each build made two razors at a-16 and undid each one, interleaved, two rounds, with the 1-minute load at 5.2 to 6.4:

| Step        | Runtime commit, selector |     By tag | Frame busy, selector |   By tag |
| ----------- | -----------------------: | ---------: | -------------------: | -------: |
| First E     |            41.5, 42.2 ms | 28.8, 26.7 |          304, 315 ms | 289, 265 |
| First undo  |            31.5, 31.6 ms | 19.3, 18.1 |          226, 224 ms | 187, 208 |
| Second E    |            31.3, 31.0 ms | 20.1, 18.7 |          244, 236 ms | 230, 220 |
| Second undo |            30.5, 30.6 ms | 18.5, 17.9 |          200, 201 ms | 188, 204 |

Over 4 seconds of playback from a-16, the frame's main thread was busy for 1,406 to 1,580 ms with the selector and 1,305 to 1,377 ms by tag, three runs each.

The bridge's live-document check walks the preview page three times per timing update. Reading each element's attributes through `element.attributes` made an `Attr` object per attribute, 17,214 of them on review-8, and took 8.4 ms of a 10.0 ms walk. Reading names and then values takes the walk to 7.3 ms, median of 36 interleaved walks in the preview frame, with the same markup.

## Mixer

The mixer must not cost playback, must be heard within about 50 ms of a fader move, and must paint every frame of a drag. Measured on November 20, 2026 on the shared i5-14400F, with other agents' browser runs between ours.

Playback with the mixer open against `main` used `scripts/bench-vs-studio.ts --editor cutroom --footage-only --bus` (the five-minute, 100-cut 1080p project with its music bed through a bus with a compressor), adding `--mixer` on this branch. Headed Chromium on XWayland, two runs per invocation, in the order main, branch, branch, main. Late holds are 30 fps pictures held longer than two display frames in ten seconds of 1x playback, read from the frame numbers in the composited screencast; editor frames are the editor page's animation-frame intervals during the same ten seconds.

| Build      |   Pictures/s | Late holds / 10 s |  Longest hold | Editor frame p95 | Editor frames over 25 ms |
| ---------- | -----------: | ----------------: | ------------: | ---------------: | -----------------------: |
| main       | 29.4 to 29.5 |      10, 14, 7, 6 | 133 to 150 ms |  18.0 to 18.5 ms |               2, 6, 0, 0 |
| mixer open | 29.3 to 29.6 |      6, 5, 10, 12 | 116 to 133 ms |  17.8 to 18.6 ms |               2, 0, 2, 1 |

Fader to sound, headed: a press on the Voices cap and one move from -30 dB to 0 dB while a tone played through the bus, timed from the editor's `pointermove` to the first sample of the bus's post-fader meter in the preview at least halfway (in dB) to the new level, on one clock (`performance.timeOrigin`). Eight trials: median 20.5 ms, longest 23.9 ms. That includes the meter's own read granularity.

A 60-step drag at one move per animation frame moved the cap on all 60 frames, with a 17.5 ms frame p95 and no frame over 25 ms.

The original 16-strip tone run took 3.63 ms per frame of editor main-thread task time with the mixer open and 1.94 ms closed. Script accounted for 0.28 ms open and 0.29 ms closed. The extra 1.69 ms exceeded the 1 ms budget. The earlier `clip-path` version had taken 4.56 ms open.

The retest used the same i5-14400F, headed Chromium 155.0.8059.84 on a 60 Hz XWayland display, and all 16 meters in view at 2760 × 1451 CSS pixels and 0.625 device scale. Twelve tracks played stereo tones, three through separate buses, plus Main. The moving-level fixture modulated the stereo tones and ran a volume lane on one bus. Each table row averages two five-second windows per state at 1×, after playback had settled. All windows delivered 300 editor animation-frame intervals, with a 16.8 ms p95. The values are Chromium DevTools `TaskDuration` and `ScriptDuration` in editor-renderer CPU milliseconds per interval, using `threadTicks`. Task time includes script.

| Fixture and build                            | Open task | Closed task | Added task | Open script | Closed script |
| -------------------------------------------- | --------: | ----------: | ---------: | ----------: | ------------: |
| Steady tones, `f0197b27`                     |     4.568 |       2.527 |      2.040 |       0.272 |         0.266 |
| Steady tones, grouped layers                 |     2.021 |       2.267 |     -0.246 |       0.256 |         0.230 |
| Moving levels and automation, `f0197b27`     |     8.826 |       2.580 |      6.246 |       0.313 |         0.232 |
| Moving levels and automation, grouped layers |     3.482 |       2.604 |      0.878 |       0.285 |         0.236 |

The baseline trace for moving levels put 5.71 ms per frame into Chromium's layer building with the mixer open, and 0.78 ms closed. The scrolling strips and pinned Main now each have a shared compositing layer. The meter bars still move in 3 px segments, the peak lines in 1 px steps, and the 16 meters still use one sample subscription. Idle fader caps release their layer hints, and the automated cap reads its range on resize. Stopped and closed states were checked in the running editor.

These figures cover the editor main thread. The sandboxed preview renderer, compositor, GPU, and time preempted by other processes are outside the measurement. A separate run with moving levels and fixed bus gains during heavier host load measured 6.468 ms open and 4.582 ms closed, with script at 0.561 ms and 0.433 ms respectively. That run exceeded the budget and had up to 38 editor intervals over 25 ms in five seconds. Some exploratory windows fell to about 1 Hz, consistent with Chromium's background throttling. The steady and automated runs in the table held display cadence throughout.

## Range exports

A marked export mixes only the audio heard within a second of its range ([architecture](architecture.md#export-dialog)). Each case below exports two seconds (60 frames, Draft, 720p) through the editor's render route, one export at a time on a shared machine. The 500-clip project is `timelineWorkload(500)`: 240 linked picture and sound pairs over ten minutes. The interview project has ten linked interview cuts, b-roll, titles and a 60-second music bed. Planning is the time between the extraction and browser-start stages, where the mix runs beside plan hashing.

| Range                   | Main `f3ea6c9` total |  Main planning | Range mix total | Range mix planning |
| ----------------------- | -------------------: | -------------: | --------------: | -----------------: |
| 500 clips, 0:00 to 0:02 |               31.3 s |         19.0 s |  17.4 s, 15.1 s |       6.1 s, 5.6 s |
| 500 clips, 5:00 to 5:02 |       29.6 s, 28.4 s | 17.9 s, 17.2 s |  15.2 s, 15.4 s |       5.7 s, 5.7 s |
| Interview, 0:00 to 0:02 |         8.9 s, 8.1 s |   3.3 s, 3.3 s |    6.4 s, 7.6 s |       1.8 s, 2.2 s |
| Interview, 0:30 to 0:32 |         8.2 s, 8.2 s |   3.3 s, 3.3 s |    7.1 s, 7.6 s |       2.5 s, 2.6 s |

The interview's music bed starts at 0:00, so its 0:30 range still mixes 33 seconds of audio. A second main run of the 500-clip 0:00 case stalled at browser start, an intermittent stall that predates this change, and was cancelled. Forcing the full mix through the same pipeline gives byte-identical AAC packets for both the 500-clip 5:00 range and the interview 0:30 range. Against main, the decoded audio has zero lag, the same sample count and a 37 to 40 dB signal-to-difference ratio, which is main's second AAC encode.

## Exports from the source

An export whose every frame is one plain video clip draws from its sources with FFmpeg and starts no browser ([architecture](architecture.md#export-dialog)). Each case below exports through the editor's export route at Standard quality, one export at a time on a machine shared with other agents, alternating main `f2452ea` and the direct path on the same projects. Main's frame cache was warm, so its figures are its faster repeat-export case. Peak memory is the summed PSS of the export's processes; CPU is their total CPU time.

The interview is 45 seconds at 1080p30: ten linked BT.709 interview cuts with a frame counter burned in, three picture-only b-roll clips on V2 (one 720p, one 23.976 fps), a music bed at -12 dB and two titles. The 300-clip project is `timelineWorkload(300)` on a 720p copy of the interview: 140 linked pairs and 20 titles over 5:50. The plain project is the same layout with 150 pairs and no titles, 6:15 long.

| Export                               |      Main time |    Direct time | Main peak memory | Direct peak memory |   Main CPU | Direct CPU |
| ------------------------------------ | -------------: | -------------: | ---------------: | -----------------: | ---------: | ---------: |
| Interview, 5 s (0:05 to 0:10)        | 12.7 s, 13.6 s |   2.1 s, 2.1 s |           4.5 GB |             1.0 GB | 36 to 55 s |       11 s |
| 300 clips, 5 s (0:05 to 0:10)        | 21.5 s, 19.1 s |   1.8 s, 1.7 s |    9.6 to 9.9 GB |             1.0 GB | 62 to 94 s |       10 s |
| Plain, 5 s (0:05 to 0:10)            | 20.9 s, 19.2 s |   1.8 s, 1.7 s |  10.4 to 10.6 GB |             1.0 GB | 52 to 94 s |       10 s |
| Plain, 30 s (0:05 to 0:35)           |         51.2 s |          5.6 s |          10.6 GB |             2.8 GB |      181 s |       59 s |
| Plain, whole 6:15                    |        471.5 s | 62.1 s, 62.1 s |           9.2 GB |             3.7 GB |     2508 s |      792 s |
| Interview, 30 s (both capture)       |         34.1 s |         41.4 s |          11.4 GB |            11.3 GB |      177 s |      223 s |
| Interview, whole 0:45 (both capture) |         42.0 s |         40.6 s |          10.3 GB |            10.3 GB |      238 s |      186 s |
| 300 clips, 30 s (both capture)       |         50.0 s |         53.1 s |           9.2 GB |             9.8 GB |      188 s |      246 s |

The interview's 30-second range and whole timeline, and the 300-clip project's 30-second range, include b-roll or titles, so both builds capture them in the browser; their times moved with the machine's load (its load average reached 35 during these runs), not the code.

A first export of the interview's 5-second range on main, before its frame cache held those frames, took 16.5 s. Against main's exports, the direct ones show the same source frame in every frame (read from the burned-in counter) of all five direct exports above, including the 11,250 frames of the whole plain timeline, with mean differences of 0.9 to 1.5/255 and no more than 0.32/255 bias per channel. Range exports carry sample-identical sound; the whole timeline has the same 18,000,000 samples at 67 dB SNR, the difference of the two paths' AAC encodes. Compared with the decoded source frames of the interview range, the direct frames measure 47 to 48.5 dB PSNR and main's 34 to 34.6 dB: frame capture reads each frame through a JPEG extraction and a JPEG screenshot.

### Mixed exports

When only some runs need the browser, the source runs encode while HyperFrames plans and captures the rest. Same projects and conditions as above; main's figures are from the table above and a run of the 300-clip whole timeline.

| Export                         |           Main |            Mixed | Peak memory, main / mixed |      Captured runs |
| ------------------------------ | -------------: | ---------------: | ------------------------: | -----------------: |
| Interview, 30 s (0:05 to 0:35) | 34.1 s, 41.4 s |           15.4 s |             11.4 / 6.1 GB |                  1 |
| Interview, whole 0:45          | 42.0 s, 40.6 s |           25.0 s |             10.3 / 6.0 GB |                  2 |
| 300 clips, 30 s (0:05 to 0:35) | 50.0 s, 53.1 s |           21.4 s |              9.8 / 9.9 GB |                  1 |
| 300 clips, whole 5:50          |        612.2 s | captured as main |                    8.9 GB | 20, over the limit |

Each output shows the same source frame as main's in every frame, with sample-identical sound for ranges and 49.6 dB SNR for the whole interview (the two AAC encodes). About 8 s of each mixed export is HyperFrames planning and frame extraction, and each captured run then spent 6 to 7 s starting browsers, so these exports allowed at most three captured runs. Before that limit, the 300-clip whole timeline captured its first seven runs at about 13 s each, then one browser start stalled until Cutroom's 150-second start-up limit failed the export.

### One capture for every run

Every captured run of an export now shares one start of its capture browsers, sized to the frames they capture, so the run limit is gone. These fixtures rebuild the layouts above (interview: ten linked 1080p BT.709 cuts with a burned-in frame counter, three b-roll clips including a 720p and a 23.976 fps one, a music bed and two titles; 300 clips: `timelineWorkload(300)` on a 720p copy with 20 titles), exported whole at Standard quality through the export route, one at a time on a shared machine. Peak memory is the summed PSS of the export's processes.

| Export                | Main `ca73ce9`                 | One capture            | Peak memory, main / one capture | Free at start |
| --------------------- | ------------------------------ | ---------------------- | ------------------------------- | ------------: |
| Interview, whole 0:45 | 27.6 s, 24.3 s (2 starts)      | 18.2 s, 19.1 s, 18.8 s | 6.2 to 7.2 / 7.0 GB             |  19 to 22 GiB |
| 300 clips, whole 5:50 | 456.7 s (every frame captured) | 161.7 s, 2 browsers    | 9.2 / 13.1 GB                   |      22.6 GiB |
| 300 clips, whole 5:50 |                                | 222.8 s, 1 browser     | 8.0 GB                          |      19.5 GiB |

On the 300-clip timeline the shared capture holds 9.2 GB of Chromium with two browsers and 4.2 GB with one; the source parts' four FFmpeg encoders beside it hold 3.0 to 3.6 GB, which the browser plan now reserves, so with 19.5 GiB free it starts one browser instead of two. Against main, every one of the 10,500 frames shows the same source frame, with a mean difference of 0.97/255 (1.33 at worst) and at most 0.29/255 bias per channel, and the sound has the same 16,800,000 samples at 48.1 dB SNR, the two paths' AAC encodes. The interview's output is identical to main's. No browser start stalled in any of these exports.

### Adjustment grade capture

Review of #368 measured a 12-second synthetic 1080p30 MP4 at 9.6 s without a layer and 69.8 s with a 10-second graded adjustment. The 300 graded frames added about 201 ms each, or about six seconds per graded second at 30 fps. At that measured per-frame cost, 7,200 graded frames in a two-minute 60 fps span would add about 24 minutes. That last figure is an extrapolation. Mixed MP4 only sends the adjustment's span and other runs that need the browser to capture.

For jobs with a graded adjustment, the producer uses screenshots for every frame it captures. That includes marked ranges outside the grade and every exported frame in MOV, WebM and GIF. In the follow-up review, a 60-frame MOV took 12% longer with a three-frame grade on this path.

On Electron 45.2.3 (Chromium 156.0.8078.80) at device pixel ratio 2, the native viewer played a synthetic 1080p60 clip with a title under the grade and the footage pipeline disabled. At the same 314 × 177 CSS-pixel viewer size, the capture canvas shrank from 3840 × 2160 to 628 × 353. The graded title pixel stayed RGB (72, 104, 24). Across three 3.5-second samples, the observed distinct pictures per second were 28 to 30 before and 27.7 to 28 after. Electron's frame subscription delivered at most 30 samples per second in this headless run, so it cannot establish 60 fps playback.

The headed Wayland test used a 1237 × 696 CSS-pixel viewer on a 60 Hz display and emulated DPR 2 for the preview. It played synthetic 1080p60 footage with an HTML title under the grade and the footage pipeline off. In two 4.5-second windows, the adjustment canvas received 53.6 and 59.1 paint events per second at 2474 × 1392. Capturing at 1237 × 696 during playback reduced the capture area by 75%. The two playback runs received 54.9 and 58.2 paint events per second. The ranges overlap. The canvas returned to 2474 × 1392 on pause, and the decoded screenshots of the same paused frame matched pixel for pixel.

### Placed clips and stills

Clips the inspector moved, scaled, rotated, cropped or faded, and image stills, now draw from their sources too ([architecture](architecture.md#export-dialog)). The workload is the interview above with five cuts edited (punch-ins at 115 to 125%, three of them moved, and one cut at 60%, turned 4 degrees and moved, over the page colour), a 1080p PNG slide and a 4:3 JPEG photo over cuts, b-roll, the music bed and two titles, exported whole at Standard quality.

| Export                       | Before (one capture) | Placed from source | Peak memory, before / after |
| ---------------------------- | -------------------: | -----------------: | --------------------------: |
| Edited interview, whole 0:45 |       37.4 s, 38.6 s |     25.8 s, 27.6 s |                9.7 / 8.1 GB |

The photo is letterboxed over an interview cut that shows around it, so it stays in the browser and the server log says why; the titles do too. Against the capture, the frames have a mean difference of 0.40/255 (1.14 at worst) and at most 0.82/255 bias, with sample-identical sound. Every frame whose counter is visible reads the same source frame; in the two punch-ins without an upward move the counter is scaled off the frame, and each of those 266 frames is closer to the capture's same frame (at most 1.14/255) than to either neighbour.

### Adjustment grades over footage

On the same 12-second 1080p30 test with two synthetic BT.709 colour-bar cuts, one clip grade and a ten-second adjustment, a Standard MP4 with libx264 took 71.4 s using browser capture for the 300 graded frames and 5.7 s when FFmpeg applied the adjustment. Both exports contained 360 frames. The FFmpeg run finished with the browser executable disabled. The same cuts with the adjustment removed took 3.7 s.

Over every pixel in the 300 graded frames, the mean absolute error by RGB channel was 0.78, 0.56 and 0.79 out of 255, with maxima of 28, 28 and 31. The largest differences were at colour boundaries in the bars. Frame capture extracts and screenshots frames as JPEG, so edge pixels can differ between the two paths. Titles, dissolves and effects that need the browser still use capture for their own runs.

### GPU encoding

An export drawn wholly from its sources encodes with NVENC when the server's probe finds it working ([architecture](architecture.md#export-dialog)). On November 15, 2026, each case below exported through the export route at Standard quality, alternating main `f736424` and this change on an RTX 5060 (driver 615.78) and an Intel Core i5-14400F shared with other agents, so both columns carry the same load. The fixtures are noisier than the ones above, with light film grain over moving test patterns, which costs libx264 more: the interview is 45 seconds of ten linked 1080p30 BT.709 cuts, three b-roll clips (one 720p, one 23.976 fps), a music bed and two titles; the plain project is 150 linked cuts of a 720p copy, 6:15 long; the 300-clip project is the same with 140 pairs and 20 titles. Quality is measured against the same export at CRF 0, which is lossless, over every frame.

| Export                        |        Main time |       GPU time |     Main CPU |    GPU CPU |    Peak memory, main / GPU | Size, main / GPU | PSNR, main / GPU | VMAF, main / GPU |
| ----------------------------- | ---------------: | -------------: | -----------: | ---------: | -------------------------: | ---------------: | ---------------: | ---------------: |
| Interview, 5 s (0:05 to 0:10) |     5.3 s, 4.5 s |   2.6 s, 2.1 s |     31, 33 s |     7, 8 s |               1.1 / 0.5 GB |    10.5 / 8.4 MB |   47.4 / 47.8 dB |    99.88 / 99.90 |
| Plain, 30 s (0:05 to 0:35)    |   18.2 s, 26.5 s |   6.3 s, 6.7 s |   127, 132 s |   16, 16 s |               2.8 / 1.3 GB |   39.8 / 42.1 MB |   50.0 / 50.7 dB |    99.57 / 99.77 |
| Plain, whole 6:15             | 243.9 s, 238.4 s | 53.0 s, 57.4 s | 1613, 1604 s | 176, 180 s | 3.7 to 3.8 / 1.7 to 1.8 GB |     498 / 527 MB |                  |                  |

The first GPU export after the server starts includes the 0.4 s probe. Mixed exports encode their captured runs with NVENC too, so a blur or highlight no longer puts the whole export on libx264 ([below](#mixed-exports-on-nvenc)).

NVENC's settings for each tier were chosen against libx264's on four 10-second clips: a vertical 1080x1920 camera clip and a 1080p camera clip, both from DNxHR masters, a 1080p screen recording, and 1080p test patterns under film grain. Each was encoded from a lossless copy with the direct path's settings (one closed GOP, no B-frames) and compared with that copy over every frame. The target was NVENC at or above libx264's PSNR and VMAF at a similar size; the table shows the settings that met it.

| Tier, clip                |           libx264 |     NVENC | Size, libx264 / NVENC | PSNR, libx264 / NVENC | VMAF, libx264 / NVENC |
| ------------------------- | ----------------: | --------: | --------------------: | --------------------: | --------------------: |
| Standard, vertical camera |    medium, CRF 18 | p5, CQ 23 |        14.1 / 13.9 MB |      48.58 / 49.30 dB |         96.81 / 97.67 |
| Standard, camera          |    medium, CRF 18 | p5, CQ 23 |          3.3 / 3.7 MB |      49.01 / 49.34 dB |         96.40 / 96.87 |
| Standard, screen          |    medium, CRF 18 | p5, CQ 23 |        0.15 / 0.17 MB |      52.36 / 52.11 dB |         97.27 / 97.18 |
| Standard, grain           |    medium, CRF 18 | p5, CQ 23 |        31.5 / 14.7 MB |      40.32 / 40.23 dB |         98.70 / 98.99 |
| High, vertical camera     |      fast, CRF 15 | p5, CQ 20 |        22.0 / 20.2 MB |      49.91 / 50.28 dB |         98.10 / 98.36 |
| High, camera              |      fast, CRF 15 | p5, CQ 20 |          4.8 / 6.0 MB |      49.65 / 49.91 dB |         97.10 / 97.39 |
| High, screen              |      fast, CRF 15 | p5, CQ 20 |        0.17 / 0.20 MB |      52.46 / 52.54 dB |         97.32 / 97.31 |
| High, grain               |      fast, CRF 15 | p5, CQ 20 |       116.9 / 20.2 MB |      41.85 / 40.28 dB |         98.79 / 99.20 |
| Draft, vertical camera    | ultrafast, CRF 28 | p3, CQ 30 |          5.2 / 4.9 MB |      43.17 / 46.47 dB |         86.41 / 93.75 |
| Draft, camera             | ultrafast, CRF 28 | p3, CQ 30 |          2.4 / 1.5 MB |      43.71 / 47.22 dB |         90.07 / 94.06 |
| Draft, screen             | ultrafast, CRF 28 | p3, CQ 30 |        0.14 / 0.12 MB |      50.21 / 51.39 dB |         95.88 / 96.74 |
| Draft, grain              | ultrafast, CRF 28 | p3, CQ 30 |          7.6 / 7.6 MB |      37.83 / 39.22 dB |         94.04 / 97.02 |

The screen recording is the one clip where Standard NVENC trails, by 0.25 dB and 0.09 VMAF, at a 160 KB file. NVENC keeps to the H.264 level it signals, 4.0 at 1080p30, so grain at High stops near 16 Mbit/s, where libx264 writes 93 Mbit/s under the same level; its PSNR is 1.6 dB lower there and its VMAF higher. Spatial and temporal AQ, P7 and P6 lowered PSNR and VMAF or cost time without a gain. Encoding the camera clip took NVENC 1.4 s of wall time against libx264's 5.6 s, most of NVENC's CPU being the decoder. Comparing frames with different colour tags makes FFmpeg convert one side first, which cost 16 dB on these measurements before both sides were tagged alike.

### Mixed exports on NVENC

The MP4 stitcher keeps the first part's codec setup, so a mixed export's captured runs and source parts need one encoder. Captured runs used to be libx264, so one blur or highlight moved the whole export onto it. HyperFrames now encodes the captured runs with NVENC's settings for the tier, and if NVENC fails on either side, libx264 exports the whole range again. On December 9, 2026, the 3-minute 1080p30 talking-head cut (jump cuts, punch-ins, two dissolves, b-roll, six titles, a clip grade and a look, with moving grain), plus one 3-second blur over a face-sized box at 0:30, exported at Standard quality through the export route, alternating main `cc8f4753` and this change, each run alone under the browser lock and starting at a one-minute load under 7, on the same RTX 5060 and i5-14400F.

| Build       | Encoder    |           Time |            CPU | Peak memory |   Size |
| ----------- | ---------- | -------------: | -------------: | ----------: | -----: |
| Main        | libx264    | 199.6, 213.8 s | 2,576, 2,549 s | 6.7, 5.7 GB | 440 MB |
| This change | h264_nvenc | 157.1, 150.5 s | 1,882, 1,775 s | 5.0, 5.0 GB | 298 MB |

That is 1.34× faster with 29% less CPU. Both exports captured the same 90 frames under the blur. Over the 10 seconds around it the two outputs are 40.9 dB PSNR apart, the gap two lossy encodes of this grain leave, and the blurred frame looks the same in both. With `CUDA_VISIBLE_DEVICES` empty the export fell back to libx264 and matched a libx264 export's colours (mean RGB error 1.07, 0.56 and 0.97 against capture for both).

### Titles over graded footage and b-roll

A lower third used to stay off the source path unless exactly one plain, ungraded video lay under it. A graded talking head or a b-roll insert sent its frames to whole-frame capture, which made the whole export a mixed one, so every source part fell back to libx264 beside the capture browsers. The title layer now sits on the highest clip beneath it when that clip is full-frame opaque video, graded or not ([architecture](architecture.md#export-dialog)).

The workload is 3:00 of synthetic 1080p30: 70 jump cuts of a graded (temperature and contrast) talking head with linked sound, eight 4-second picture-only b-roll inserts, six 4-second lower thirds (one over a b-roll insert) and a music bed. It was exported whole at Standard quality through the export route on December 7, 2026, alternating main `26db10a` and this change, each run starting at a 1-minute load of 8 or less, on an RTX 5060 (driver 615.78) and an Intel Core i5-14400F shared with other agents. Main needed 7.9 GB free to start its capture browsers, more than the machine had, so both builds ran with the memory check's 2 GB reserve lowered to 0.5 GB; main then started one browser. CPU is the machine's busy time over the export.

| Export     | Main time      | Main realtime | Change time  | Change realtime | Main CPU     | Change CPU | Peak load, main / change |
| ---------- | -------------- | ------------- | ------------ | --------------- | ------------ | ---------- | ------------------------ |
| Whole 3:00 | 253.6, 255.1 s | 0.71x, 0.71x  | 81.0, 84.1 s | 2.22x, 2.14x    | 2317, 2385 s | 780, 849 s | 41 to 43 / 17 to 19      |

Main captured the 720 titled frames in the browser (212 s with the source parts encoding beside it); the change captures the six title layers in 36 s, one after another, then encodes every frame from the sources with NVENC in 38 s. Against main's output with the same encoder (libx264), the frames without a title are identical, the title switches on and off at the same frames, the titled frames differ by 1.4 to 1.8/255 on average with at most 1.3/255 bias (the grade's LUT against the browser's shader, as in [colour grading](architecture.md#colour-grading)), and the sound is sample-identical.

### Titles under adjustment grades

A timeline-wide adjustment grade sent every titled frame to whole-frame capture, which made the export a mixed one. Its graded adjustment also makes the browser screenshot every frame it captures. Now the title layer is laid over the footage with the grades between them applied first, and grades above the title applied to both, compositing in RGB as the browser does ([architecture](architecture.md#export-dialog)).

The workload is 3:00 of synthetic 1080p30: 56 jump cuts of a graded talking head (noisy test pattern at 31 Mbit/s) with linked sound, a punch-in (115%, moved) on every fourth cut, two 20-frame dissolves, eight 4-second picture-only b-roll inserts, six 4-second lower thirds and a music bed, under one adjustment grade on the top track. It was exported whole at Standard quality through the export route on December 8, 2026, alternating main `c1a21e2` and this change, each run starting at a 1-minute load of 8 or less with 9 GB or more free, on an RTX 5060 and an Intel Core i5-14400F shared with other agents. Both builds ran with the memory check's 2 GB reserve lowered to 0.5 GB, which main needed to start at all on that machine. CPU is the machine's busy time over the export; memory is the peak summed PSS of the export's processes.

| Export     | Main           | Change         | Main CPU     | Change CPU   | Peak memory, main / change | Captured frames |
| ---------- | -------------- | -------------- | ------------ | ------------ | -------------------------- | --------------: |
| Whole 3:00 | 367.0, 436.4 s | 206.1, 224.8 s | 4725, 4916 s | 2679, 3057 s | 6.5 to 7.9 / 7.0 to 7.1 GB |        760 / 87 |

The 87 frames still captured are the two dissolves and the titles that land on punch-ins, so both builds stay mixed exports with libx264. Without the adjustment layer main took 161.2 s for the same cut, and 151.7 s with NVENC and nothing captured; the browser's frames, not the CPU encoder, were the cost. Against main's output, all 4,680 frames without a title are identical, each title starts and ends on the same frame, the titled frames differ by 0.1 to 1.5/255 on average with at most 1.03/255 bias, and the sound is sample-identical.

### Titles over punch-ins

A title that landed on a punched-in cut went to whole-frame capture, which made the export a mixed one with every source part on libx264 beside a capture browser. The title layer now sits on a placed clip that covers the frame, drawn as on any other run ([architecture](architecture.md#export-dialog)).

The workload is the cut above without its two dissolves, so the titles on punch-ins (47 frames) were the only captured frames. It was exported whole at Standard quality on December 8, 2026, alternating #674 before its review fix (`2189eef`) and this change, under the same conditions and memory reserve.

| Export                | Before         | After          | CPU, before / after       | Peak memory, before / after | Encoder, before / after |
| --------------------- | -------------- | -------------- | ------------------------- | --------------------------- | ----------------------- |
| Whole 3:00            | 182.2, 180.8 s | 148.8, 141.5 s | 2318, 2303 / 1768, 1607 s | 5.5 to 5.8 / 2.8 to 2.9 GB  | libx264 / NVENC         |
| Whole 3:00, dissolves | 195.9 s        | 193.3 s        | 2541 / 2472 s             | 7.3 / 5.8 GB                | libx264 / libx264       |

With nothing captured, the export no longer starts a browser for the footage, encodes on the GPU, and needs about 4 GB free to start instead of about 8. With the dissolves, both builds stay mixed and take the same time. Against the previous change's output, both with libx264, every frame except the 47 titled punch-in frames is identical, those differ by 0.93 to 1.15/255 on average with at most 0.29/255 bias, and the sound is sample-identical.

### Dissolves on the source path

Any cross dissolve sent its frames to whole-frame capture, which made the export a mixed one with every source part on libx264 beside a capture browser, and the memory check asked for about 8 GB free to start. That held even when b-roll covered the dissolve. Now FFmpeg blends the two cuts with the browser's linear opacity ramp, each with its own grade and placement, and grades above them apply to the blend ([architecture](architecture.md#export-dialog)).

The workload is the cut above with its two 20-frame dissolves moved to the first cuts clear of b-roll and titles, one of them out of a punch-in. Nothing else in it is captured. It was exported whole at Standard quality on December 8, 2026, alternating #676 (`45b5107`) and this change, under the same conditions and memory reserve. This change also ran with GPU encoding turned off, to compare frames on one encoder.

| Export             | Before         | After          | CPU, before / after       | Peak memory, before / after | Encoder, before / after |
| ------------------ | -------------- | -------------- | ------------------------- | --------------------------- | ----------------------- |
| Whole 3:00         | 182.8, 203.5 s | 137.6, 139.6 s | 2320, 2790 / 1551, 1618 s | 6.0 / 3.1 GB                | libx264 / NVENC         |
| Whole 3:00, no GPU | 182.8, 203.5 s | 214.7, 171.2 s | 2320, 2790 / 3028, 2124 s | 6.0 / 4.5 GB                | libx264 / libx264       |

On libx264 alone the change is no faster, so the time comes from encoding on the GPU; memory falls either way because no browser starts for the footage. Against the previous change's output, both with libx264, 4,428 of 5,400 frames are identical. The 40 dissolve frames differ from the browser's by 0.73 to 0.98/255 on average with at most 0.49/255 bias. The other 932 differing frames lie in the two parts that held a dissolve: the old export split those parts at the captured run, so its keyframes moved, and they differ by at most 1.32/255 on average and 0.49/255 bias. The sound is sample-identical.

### Stacked grades in one lookup

FFmpeg's `lut3d` costs about 16 s of CPU per 300 frames of 1080p, and a graded clip under an adjustment grade paid it twice. Grades with nothing between them now fold into one baked cube, so each picture runs one lookup per stack ([architecture](architecture.md#export-dialog)). In the cut from the dissolve section, 4,400 of its 5,400 frames ran two lookups and now run one; punch-ins, dissolves and titled frames still run two, because the picture changes between their grades.

It was exported whole at Standard quality on December 8, 2026, alternating main (`52bf7f0`) and this change, each run starting at a 1-minute load of 8 or less with 7.3 to 8 GB free, so every run captured its titles first.

| Export             | Before         | After          | CPU, before / after       | Encoder |
| ------------------ | -------------- | -------------- | ------------------------- | ------- |
| Whole 3:00         | 145.1, 149.4 s | 126.1, 127.7 s | 1713, 1783 / 1374, 1398 s | NVENC   |
| Whole 3:00, no GPU | 228.2 s        | 216.3 s        | 3117 / 3033 s             | libx264 |

Against main's libx264 output, 1,174 frames are identical and the rest differ by at most 1.87/255 on average with at most 0.11/255 bias per channel: the folded cube skips the 8-bit rounding between the two lookups, and the encoder spreads that across the noisy picture.

A run folds only while the folded lookup stays gentle. Folded after a steep grade, a later grade is interpolated across a lattice step the steep one stretches over several of its own, and a steep grade folded after a gentle one is interpolated the same way, so the check measures the fold rather than the grades before it. The fixture is a lossless 1280 × 720 video of 32,768 flat 20-pixel patches covering the RGB cube at 32 levels per channel, drawn from its source under a clip grade and a look (contrast 0.4, saturation 0.3, temperature 0.2), and compared with the grades' maths with 8-bit rounding between them, as the browser draws them. Values are mean / maximum error out of 255, then the share of patches more than 4/255 off.

| Clip grade                                                         | Steepness |            Folded | Split at the steep grade |
| ------------------------------------------------------------------ | --------: | ----------------: | -----------------------: |
| Exposure 0.2, contrast 0.1                                         |       1.3 |    1.08 / 5.5, 0% |        folded, unchanged |
| Exposure 1.5, contrast 0.8                                         |       5.1 | 0.83 / 10.0, 2.8% |         0.71 / 5.6, 0.3% |
| Also temperature 0.6, saturation 0.9, shadows 0.8, highlights −0.8 |       9.3 | 1.29 / 17.2, 5.0% |         1.00 / 6.1, 0.3% |

A model of the same comparison over 48 levels per channel kept the fold within 5.5/255 and 0.2% for exposure +1.5 alone (2.8), and within 4/255 for contrast 0.8 (1.8) and exposure 1 (2.0). Folding two 65-point cubes and measuring the result takes about 30 ms against the 114 ms of parsing each, once per distinct stack. A second lookup costs real export time, so the cutoff stays at 3 rather than lower: a 10-second 1080p clip graded exposure +1.5 under a look (contrast 0.5, saturation 0.2, temperature −0.1) exported in 4.95 s folded and 6.23 s as two lookups on NVENC (26% longer), and 6.42 and 7.06 s on libx264 (10%), medians of interleaved runs on December 9, 2026, each starting at a one-minute load of 9 or less.

Planning writes each baked grade straight to its file and reads one back, once, only when a fold needs its points. Before, it kept every cube's 7.4 MB of text until planning ended and parsed the shared look again for every stack. Preparing 100 clips with distinct grades under one look, interleaved with main at a one-minute load under 5:

| Build       |         Time | Heap growth |   Peak memory |
| ----------- | -----------: | ----------: | ------------: |
| main        | 56.8, 54.0 s | 715, 733 MB | 2.32, 2.55 GB |
| This change | 47.1, 48.0 s | 363, 380 MB | 1.29, 1.25 GB |

The rest is the work itself: baking each grade, and folding and writing each distinct stack.

### Graded colours rounded, not truncated

FFmpeg's `lut3d` converts its 8-bit output with `av_clip_uintp2(value * 255)`, which truncates, in every release from 4.4 through 9.1. A graded direct export drew 0.4 levels dark on average: Warm Daylight lifts black's red to 2.91 levels, and the export drew 2. Each cube the export writes is now half a level up, so the lookup rounds. Folds read cubes back without the offset.

Every 8-bit colour, 16.7 million, went through the exported cube and `lut3d`, and was compared with the grades' maths in double precision, rounded to 8 bits. Per colour the error is the largest channel difference in levels; the bias is the signed mean over all channels. FFmpeg 7.0.2 and 9.0.1 gave identical results.

| Grade                                                                                     | Exact colours, before / after |  Mean error |         Bias |     Max |
| ----------------------------------------------------------------------------------------- | ----------------------------: | ----------: | -----------: | ------: |
| Exposure 0.2, contrast 0.1                                                                |                 20.9% / 95.4% | 0.79 / 0.05 | −0.40 / 0.01 |   1 / 1 |
| Warm Daylight preset                                                                      |                 17.2% / 96.7% | 0.83 / 0.03 | −0.44 / 0.00 |   2 / 1 |
| Exposure 0.5, contrast 0.3, saturation 0.3                                                |                 43.7% / 94.6% | 0.58 / 0.07 | −0.24 / 0.00 |   3 / 3 |
| Exposure 0.2, contrast 0.1 under a look, folded                                           |                 40.6% / 91.2% | 0.62 / 0.11 | −0.25 / 0.00 |   3 / 3 |
| Exposure 1.5, contrast 0.8, temperature 0.6, saturation 0.9, shadows 0.8, highlights −0.8 |                 75.4% / 89.4% | 0.44 / 0.29 | −0.08 / 0.00 | 10 / 10 |

Black and white now come out as the maths gives them, and white stays 255: FFmpeg clips the output, so the cube needs no clamp. Writing the offset digit by digit adds about 90 ms per 65-point cube. Preparing 50 distinct grades took 19.2 s instead of 17.2 s alone, and 59 s instead of 53 s under one look, with the same peak memory.

### Fewer encoders when memory is short

A mixed export reserved memory for four source encoders, 3.2 GB at 1080p, whatever was free, so a cut with one captured span asked for about 7.1 GB and refused below it. Now, when memory is short, it runs as many source encoders as fit, down to one, before it refuses. The refusal rounds the need up and the free memory down, so it can no longer read "7.1 GB ... and 7.1 GB is free".

The workload is the 3:00 cut from the dissolve section with one zoom punch-in, which sends one 108-frame run to capture, as review 7's cut did. It was exported whole at Standard quality on December 8, 2026, with 5.7 to 6.3 GB free.

| Build       | Result                                                          | Peak memory | Free memory used |
| ----------- | --------------------------------------------------------------- | ----------- | ---------------- |
| main        | refused: "needs about 7.1 GB of free memory and 5.6 GB is free" | 0.3 GB      | 0.1 GB           |
| This change | 226 s, libx264                                                  | 3.66 GB     | 3.17 GB          |

The peak split into Chromium 1.24 GB, the source parts' FFmpeg processes 2.27 GB together, the captured frames' encoder 1.04 GB and the render worker 0.52 GB. The estimate for the encoders it chose, about 3.75 GB beside the 2 GB reserve, is within 3% of the measured peak, so the per-part estimates stay as they were: most of the gap review 7 saw is the reserve.

### Titles while the footage encodes

Title layers captured one after another before any footage encoded: in a run of the cut above with stage timings, the six titles took 58 s, about 9.5 s each, of a 177 s export. Now, when no frame needs whole-frame capture and memory allows both, the titles capture while the untitled parts encode, and each titled part waits for its layer ([architecture](architecture.md#export-dialog)).

The workload is the cut from the dissolve section above, exported whole at Standard quality on December 8, 2026, alternating #678 (`adfaee3`) and this change, under the same conditions, without lowering the memory reserve.

| Export             | Before         | After          | CPU, before / after       | Peak memory, before / after | Encoder |
| ------------------ | -------------- | -------------- | ------------------------- | --------------------------- | ------- |
| Whole 3:00         | 136.3, 137.5 s | 111.2, 114.3 s | 1536, 1569 / 1598, 1646 s | 2.9 to 3.2 / 4.1 to 4.2 GB  | NVENC   |
| Whole 3:00, no GPU | 179.0 s        | 148.9 s        | 2248 / 2212 s             | 4.4 / 5.8 GB                | libx264 |

The titles share the CPU with the encode, so the 58 s they took alone shortens the export by 23 to 30 s. Memory rises by the title browsers: two browsers for a 4 s title beside the encoders need about 8.7 GB free, and with less the titles capture first, as before.

A title that runs most of the cut is the opposite case. Nearly every part waits for it, so there is little to encode meanwhile, and beside the encoders it gets about two browsers fewer. With one title from 5 s to 5 s before the end and no dissolves (a dissolve under a title goes to frame capture), the export took 501.9 s beside the encode against 386.9 s with the title first, at 9 GB free. So titles capture beside the encode only when memory gives them as many browsers there as alone, which a title that long never gets. The libx264 output is byte-identical to the previous change's, and every NVENC frame is identical.

### Formats, sizes and rates

MOV, WebM, GIF, another size and another frame rate are captured in the browser ([architecture](architecture.md#export-dialog)). On November 16, 2026, each case below exported the whole of a five-second 1080p30 composition, a title over a 640 x 360 picture-in-picture video, at Standard quality through the render workers, one at a time on a machine shared with other agents (13 to 14 GiB free). Two browsers captured each export. Peak memory is the summed PSS of the export's processes.

| Export                |   Time | Peak memory |    Size |
| --------------------- | -----: | ----------: | ------: |
| MP4, 1080p, 30 fps    |  8.4 s |     2.57 GB |  0.7 MB |
| MP4, 1080p, 24 fps    |  6.5 s |     2.57 GB |  0.6 MB |
| MP4, 4K               | 12.8 s |     4.31 GB |  3.1 MB |
| MOV (ProRes 4444)     | 11.0 s |     1.89 GB | 30.0 MB |
| MOV (ProRes 4444), 4K | 26.2 s |     4.29 GB | 83.1 MB |
| WebM (VP9 with alpha) | 11.1 s |     1.92 GB |  0.5 MB |
| GIF                   | 15.8 s |     1.93 GB |  5.4 MB |

Transparent formats capture PNG screenshots instead of JPEG, and GIF adds a ProRes render and its own encode, which accounts for their extra time. At 4K the peak is FFmpeg's encoder rather than the browsers: two-second ranges with one browser peaked with the encoder at 2.25 GB for libx264, 2.77 GB for VP9 and 4.02 GB for ProRes (also 4.02 GB for a GIF, which encodes ProRes first), against 1.05 GB for ProRes at 1080p and a 1080p H.264 encoder too small to show beside a 1.03 GB browser. The memory plan reserves that encoder by megapixel.

Encode on the GPU, on a 20-second 1080p30 clip under film grain drawn wholly from its source (RTX 5060): 3.8 s and 3.8 s with NVENC (43.1 MB), 22.4 s and 24.5 s with libx264 (410.5 MB, which keeps grain at CRF 18; see [GPU encoding](#gpu-encoding) for quality at each tier).

### Chroma in MP4 frame capture

A browser-captured MP4 on main `786b0519` passed SDR footage through a 4:2:0 JPEG before drawing any overlays. A second chroma reduction in capture and MP4 encoding spread saturated colours across hard edges. Decoding the extraction files confirmed `yuvj420p` on main and `yuvj444p` with this change. Cutroom keeps the original source chroma sample boundaries when it expands the frame and preserves that picture as 4:4:4 JPEG until Chromium draws it. The comparison holds the screenshot and MP4 encoder settings fixed.

The chart has moving saturated edges, smooth gradients, six skin-tone patches and seeded grain. Four versions were encoded as BT.709 limited-range H.264 4:2:0 at 1920 × 1080 or 3840 × 2160, 8- or 10-bit. Each source was exported at 60 fps (90 frames), Standard quality, CPU encoding, on Chromium 155 and FFmpeg 9.0.2. All 90 frames were compared with the matching decoded source frames in RGB, using the same bicubic chroma reconstruction for the source and delivered video. Values below are absolute RGB-channel errors out of 255, in order of maximum, 99.9th percentile and mean. The bit depth in the table is the input's. MP4 delivery uses 8-bit 4:2:0.

| SDR source   |                              Hard edges |                              Gradients |                     Skin-tone patches |                                   Grain |
| ------------ | --------------------------------------: | -------------------------------------: | ------------------------------------: | --------------------------------------: |
| 1080p 8-bit  | 87.9 / 36.5 / 1.84 → 55.4 / 17.8 / 1.12 | 24.7 / 11.8 / 1.00 → 16.4 / 4.6 / 0.93 | 19.5 / 5.8 / 0.86 → 19.5 / 4.8 / 0.85 | 27.6 / 14.5 / 3.59 → 26.5 / 14.9 / 3.64 |
| 1080p 10-bit | 94.3 / 37.0 / 1.63 → 50.5 / 17.8 / 0.91 | 28.0 / 11.4 / 0.90 → 10.9 / 4.4 / 0.87 | 19.9 / 5.3 / 0.90 → 18.9 / 4.6 / 0.87 | 26.7 / 14.6 / 3.66 → 25.7 / 14.6 / 3.65 |
| 4K 8-bit     |  83.3 / 29.2 / 1.34 → 31.0 / 9.0 / 1.02 |  41.1 / 8.4 / 0.92 → 11.3 / 4.2 / 0.88 | 18.3 / 4.9 / 0.83 → 19.5 / 4.6 / 0.84 | 27.2 / 13.5 / 3.23 → 25.4 / 13.4 / 3.21 |
| 4K 10-bit    | 89.7 / 29.6 / 1.14 → 45.5 / 10.2 / 0.84 |  38.2 / 8.6 / 0.90 → 26.4 / 4.2 / 0.86 | 17.2 / 4.9 / 0.87 → 20.4 / 4.4 / 0.85 | 27.3 / 13.3 / 3.21 → 28.0 / 13.2 / 3.19 |

The benchmark forces browser capture with a cold extraction cache. Each pair was exported three times with the order alternated. Time includes the worker's startup, capture, encode and output publication. Memory is the median of each run's peak summed proportional set size for Cutroom's benchmark process, the render worker and its Chrome and FFmpeg children, sampled every 200 ms.

| SDR source   | Export time, s | Peak memory, GiB | Extracted frames, MiB |
| ------------ | -------------: | ---------------: | --------------------: |
| 1080p 8-bit  |    5.54 → 6.09 |      2.61 → 2.62 |           16.1 → 19.3 |
| 1080p 10-bit |    6.34 → 6.14 |      2.57 → 2.62 |           16.5 → 19.6 |
| 4K 8-bit     |  13.10 → 13.11 |      5.65 → 5.61 |           57.2 → 66.6 |
| 4K 10-bit    |  13.61 → 13.71 |      5.64 → 5.66 |           58.7 → 67.2 |

The PNG extraction control kept the existing JPEG browser capture. On the 4K 8-bit input it used 415 MiB of temporary frames and took 20.27 s. On 4K 10-bit it used 857 MiB and took 23.46 s. Its peak memory was 6.26 and 6.82 GiB respectively. PNG lowered mean grain error on three of the four charts. The 4:4:4 JPEG kept extraction much smaller and lowered the 99.9th-percentile edge error on the 4K chart. The direct control on the 1080p 8-bit chart measured 54.9 / 6.7 / 0.72 on hard edges.

### PNG capture experiment

We compared 4:4:4 JPEG extraction and JPEG screenshots with PNG for both stages. Each pair used the same 90-frame, 60 fps SDR chart, CPU encoding, a cold frame cache, and the same High H.264 encoder preset. PNG used source-aligned chroma sampling for opaque SDR footage. Time and peak process-group memory are medians of two runs per path. Each cell shows JPEG → PNG. Hard-edge error is the maximum / p99.9 / mean absolute RGB-channel error against the decoded source, out of 255.

| SDR source   |                     Hard-edge RGB error | Export time, s | Peak memory, GiB | Extracted frames, MiB |
| ------------ | --------------------------------------: | -------------: | ---------------: | --------------------: |
| 1080p 8-bit  | 56.3 / 16.7 / 1.09 → 54.3 / 17.1 / 0.69 |    5.63 → 8.58 |      2.50 → 2.21 |          19.3 → 125.3 |
| 1080p 10-bit | 51.9 / 17.8 / 0.87 → 49.9 / 17.1 / 0.71 |    5.65 → 8.82 |      2.54 → 2.35 |          19.6 → 213.5 |
| 4K 8-bit     |   33.2 / 9.2 / 1.02 → 30.7 / 7.1 / 0.56 |  12.35 → 22.30 |      5.38 → 4.03 |          66.6 → 466.4 |
| 4K 10-bit    |   42.2 / 9.0 / 0.81 → 33.2 / 8.4 / 0.68 |  12.77 → 26.21 |      5.29 → 4.51 |          67.2 → 838.3 |

PNG lowered mean hard-edge and grain error on all four charts. Cutroom kept JPEG for opaque MP4 capture because the PNG path took 1.5–2.1× as long and used up to 12.5× the extraction space for modest gains in worst-edge error. MP4 delivery uses 8-bit H.264 4:2:0, which subsamples chroma even when its input is lossless. For a full-chroma master, export MOV (ProRes 4444). Whole and marked MOV exports of a synthetic chart decoded as `yuva444p12le` and preserved its alternating one-pixel red and blue stripes.

### Lossless frames under a grade

Frame capture grades the picture it extracted, and a JPEG round trip leaves that picture about a level per channel off on coloured pixels (greys survive exactly). A grade multiplies that error by its slope: exposure +1.5 with contrast 0.8 about fivefold. So frame capture now extracts a video's opaque SDR frames as PNG, converted as a direct export converts it, when a grade changes that video and its frames fit on disk. The worker sizes them from three PNG frames sampled across each source, taking the largest plus a quarter, and lets lossless frames take at most half the free disk where they are cached. A video past that keeps JPEG frames, and the Export dialog says so.

The fixture is a 1280 × 720 video of 32,768 flat 20-pixel patches covering the RGB cube at 32 levels per channel, lossless H.264. Each grade was exported through frame capture and from the source (libx264), and the middle 8 × 8 pixels of every patch were compared with the grade's own maths, `bakeHfColorGradingCube`'s colour function in double precision on the decoded source. Values are mean / maximum error out of 255, then the share of patches more than 4/255 off.

| Grade                                                              |     Direct export | Frame capture before | Frame capture after |
| ------------------------------------------------------------------ | ----------------: | -------------------: | ------------------: |
| None                                                               |    0.21 / 3.0, 0% |       1.32 / 4.5, 0% |    unchanged (JPEG) |
| Exposure 0.2, contrast 0.1                                         |    1.03 / 3.5, 0% |     1.70 / 6.0, 1.1% |      1.11 / 4.2, 0% |
| Exposure 1.5, contrast 0.8                                         |    0.57 / 4.2, 0% |   2.13 / 15.0, 28.4% |      0.59 / 4.2, 0% |
| The same as a colour adjustment                                    |    0.57 / 4.2, 0% |   2.13 / 15.0, 28.4% |      0.59 / 4.2, 0% |
| Also temperature 0.6, saturation 0.9, shadows 0.8, highlights −0.8 | 1.08 / 10.6, 2.4% |   2.89 / 28.8, 22.3% |      0.93 / 4.4, 0% |

Under the last grade the 65-point lookup a direct export grades through is now the larger error.

A whole frame-capture export of a graded 10-second 1080p30 clip with moving grain took 31.7 → 39.5 s, 1.25× as long (JPEG → PNG, medians of interleaved runs at a one-minute load of 7 to 8: 32.2, 31.7, 31.7 against 39.4, 39.7; a third PNG run, which the load passed 17 during, is left out). Extracting its 300 frames alone took 2.0 → 4.2 to 5.9 s and 163 → 1,060 MB of disk, so a frame cache of a given size holds about a sixth as many graded frames. A whole ProRes 4444 MOV of a graded 10-second 1080p30 talking-head clip, which always goes through frame capture, took 47.2 → 67.8 s, 1.44× as long (medians of three interleaved runs each, every run starting at a one-minute load of 8 or less: 43.1, 47.2, 53.1 against 67.5, 67.8, 71.3 s). Ungraded footage keeps JPEG frames.

Long takes are where the disk goes. A synthetic 1080p30 talking-head take under the exposure 1.5, contrast 0.8 grade, exported whole through frame capture to MP4, one run each, with about 41 GB free. Peak is the frame cache plus captured frames on disk.

| Graded take | `main` (JPEG)    | Every graded picture as PNG        | This change                  |
| ----------- | ---------------- | ---------------------------------- | ---------------------------- |
| 4 minutes   | 666 s, 0.94 GB   | 812 s, 15.1 GB                     | 802 s, 15.1 GB, PNG          |
| 12 minutes  | the same as JPEG | about 45 GB needed, more than free | 2,008 s, 2.66 GB, JPEG, note |

The sample put the take at 2.96 MB a frame against 2.1 MB written, so the budget errs towards JPEG. At 25 minutes the change also picks JPEG, 45,000 frames and 5.4 GB. Extracting frames in windows as capture reaches them would not lower the 4-minute peak: HyperFrames plans every picture of a local video up front, and a trial with windowed extraction peaked at the same 15.1 GB and took 1,174 s against 812 s.

Choosing the fallback format: each patch chart frame was written in the format and read back, both it and the exact source were run through the grade's maths, and the table gives the difference (mean / maximum out of 255, share of patches more than 4/255 off). Size and write time are the average of 30 frames from the middle of the 4-minute take.

| Format         | Frame size | Write time | Exposure 1.5, contrast 0.8 | Also temperature, saturation, shadows, highlights |
| -------------- | ---------: | ---------: | -------------------------: | ------------------------------------------------: |
| JPEG, `-q:v 2` |    0.13 MB |      14 ms |         1.82 / 12.7, 29.4% |                                2.31 / 26.8, 22.1% |
| JPEG, `-q:v 1` |    0.32 MB |      14 ms |         1.80 / 10.8, 29.8% |                                2.30 / 24.6, 22.1% |
| WebP, lossless |    1.67 MB |     433 ms |                          0 |                                                 0 |
| PNG, level 1   |    2.29 MB |      19 ms |                          0 |                                                 0 |

JPEG at its best quality is no closer, and lossless WebP writes 23 times slower than PNG for a quarter less disk, so PNG stays the lossless format and JPEG the fallback.

### Chromium screenshot capture

Full Chromium 155 intermittently spent about two seconds inside one `Page.captureScreenshot` call. In a 96 × 54 synthetic loop, frame 11 took 7 ms to seek, inject and finish preparing, then 1,993 ms to capture. Allowing capture outside the viewport or removing the screenshot clip left the stall in place. Chromium’s `CDPScreenshotNewSurface` feature makes the DevTools request submit and read a fresh compositor surface, bypassing the wait for the legacy redraw callback. [Chromium screenshot implementation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/content/browser/renderer_host/render_widget_host_impl.cc#2401).

The same Linux machine rendered 60 frames of 1080p60 synthetic `testsrc2` footage under an opaque title. Each run used one capture browser, a cold extraction cache and High quality CPU H.264. The table shows medians of three runs. Capture fps uses the time spent seeking, injecting and taking screenshots, excluding setup and encoding. The 1080p fixture ran without the two-second stall in this measurement.

| Browser and capture mode                               | Capture fps | Screenshot, ms | Whole export, s |
| ------------------------------------------------------ | ----------: | -------------: | --------------: |
| System Chromium 155, legacy screenshot                 |        13.8 |             52 |            7.04 |
| System Chromium 155, new-surface screenshot            |        19.9 |             34 |            5.59 |
| Playwright headless shell 158, legacy screenshot       |        15.9 |             50 |            6.14 |
| Headless Electron 45 (Chromium 156), legacy screenshot |        13.7 |             53 |            6.43 |

On the 12-frame loop, the switch cut export time from 19.30 s to 1.48 s and median screenshot time from 1,993 ms to 12 ms. Electron took 1.45 s, and the shell took 1.57 s with screenshots or 1.21 s with explicit `BeginFrame` capture. All three browsers returned the expected source frame numbers. The before-and-after MP4s were byte-identical on the loop and all three system Chromium 1080p pairs.

## Seeking at 1,000 clips

A ruler click or a frame step at rest seeks HyperFrames' runtime in the preview, on both viewer paths: the native path waits for it before it holds the new picture, and the footage pipeline draws the video beneath it. The runtime used to read the timing of every media element on each paused seek and again on every frame the seek waited for its picture, and to visit every media element each time a clip near the playhead loaded its metadata. At 1,000 clips that was about 36 ms of the preview's main thread per frame step, plus about 30 ms for each neighbouring clip that loaded after a click. The paused seek now takes its candidates from the clip index the runtime's media sync already keeps, reading fresh values only for clips whose window is near the playhead, and a metadata event visits only the clips in the window. `e2e/seek-work-performance.spec.ts` counts the preview's attribute reads per paused frame step at 1,000 clips: about 38,000 now, against 396,000 before, and 800 at rest in the same time.

Measured on December 7, 2026 on a talking-head timeline of 490 linked 3 s cuts and 20 titles over a synthetic 25-minute 1080p30 H.264 take (High profile, 7.7 Mbit/s, two B-frames, a 2 s GOP) whose frames carry their number in 16 blocks along the top. Headless installed Chromium 155 on the RTX 5060 (`--use-angle=gl`), 1720x1050, muted, the scrub proxy already made. Two rounds per viewer path alternated `main` and the change, at a one-minute load of 0.6 to 2.3. Time runs from the `pointerdown` or `keydown` to the first CDP screencast frame showing the expected source frame number. Clicks hold the button 90 ms, at 20 places across the ruler at Fit, then the same 20 again; steps are 24 frames forward and back, and one-second steps are 12 each way. Every round-one picture at rest was compared with the frame FFmpeg extracts from the source, and matched it rather than its neighbours.

| Median / p95 / max, ms   |  Native, `main` |  Native, change | Pipeline, `main` | Pipeline, change |
| ------------------------ | --------------: | --------------: | ---------------: | ---------------: |
| Ruler click, first visit | 199 / 260 / 272 | 132 / 260 / 275 |     40 / 44 / 44 |     42 / 49 / 55 |
| Ruler click, revisit     | 200 / 209 / 223 | 139 / 167 / 182 |     40 / 51 / 54 |     42 / 45 / 46 |
| Frame step, first visit  | 125 / 138 / 144 |  88 / 104 / 108 |     20 / 26 / 29 |     19 / 29 / 31 |
| Frame step, revisit      | 124 / 140 / 142 |  88 / 104 / 109 |    24 / 38 / 156 |    21 / 40 / 157 |
| One second, first visit  | 132 / 159 / 165 |  99 / 123 / 135 |     59 / 65 / 80 |    59 / 82 / 161 |
| One second, revisit      | 135 / 158 / 162 | 100 / 125 / 131 |     43 / 57 / 59 |     39 / 61 / 62 |

The pipeline draws footage from its own decoders, so its times do not depend on the runtime's seek; each build has one step near 155 ms, the same in both. Two of the change's 96 pipeline steps are left out: the screencast sent no frame for them, and their pictures at rest were correct. What remains on the native path is the browser's own seek: a step decodes from the keyframe before the frame (about 40 ms on this GOP), and a click first waits for the newly visible clip's video element to load before its scrub proxy can stand in.

## Scrubbing

A ruler drag asks for a new frame on every pointer move. [Scrub proxies](architecture.md#scrub-proxies) answer those seeks from an all-intra 540-line copy of each video and show the exact frame once the pointer rests. On November 15, 2026 the same drag ran against `main` and this change: 3 s across 900 px of ruler at Fit, about 60 pointer moves a second, headless installed Chromium 155 at 1720x1050, alternating the two builds. A CDP screencast recorded every composited frame, and each frame's number was read back from blocks burned into the footage, so a picture counts only when the viewer showed a new source frame. The interview is a 90 s 1080p30 H.264 file (8 Mbit/s, 1 s GOP) with a title; the 300-clip timeline is `timelineWorkload` over a 720p copy, with each 2.5 s clip its own element.

| Three runs each                          | Interview, `main` |      Interview, proxies | 300 clips, `main` | 300 clips, proxies |
| ---------------------------------------- | ----------------: | ----------------------: | ----------------: | -----------------: |
| New pictures per second while dragging   |                 0 |              41, 51, 52 |       0, 0.3, 0.3 |      8.7, 9.3, 9.3 |
| Pointer to picture, median / worst       |      only at rest |           26-29 / 47 ms |      only at rest |   128-145 / 197 ms |
| Pictures of a frame the playhead skipped |                 0 |                       0 |                 0 |                  0 |
| Browser CPU while dragging, cores        |              4.85 |                    3.83 |               3.9 |                4.4 |
| Exact frame after a single move          |             65 ms | 150 ms (proxy at 23 ms) |                 – |                  – |

CPU was measured with the screencast off. The 300-clip timeline uses more CPU because it now loads and draws each clip it passes; it is bounded by those loads, not by decoding. A single move shows the exact frame later than before, since the source decodes only after 60 ms of rest; the proxy frame at Fit is close to the viewer's own resolution.

### Polling while a scrub proxy is made

On November 20, 2026, private Electron 45.2.3 profiles played 30 seconds at 1× on a 60 Hz Wayland display. Each timeline cut the same 1080p60 OBS HEVC recording. The 1080p H.264 editing proxy was ready before open. Filmstrips and the 540p scrub proxy were made on demand. The preview used to poll separately for every cut while the scrub proxy was pending. It now polls once per source in each pass. The footage pipeline also stops its range probe as soon as the server says the proxy is pending.

| Cold timeline | Pending requests from the preview, before → after | Canvas updates/s, before → after | Longest canvas hold, before → after | Machine load, before → after |
| ------------- | ------------------------------------------------: | -------------------------------: | ----------------------------------: | ---------------------------: |
| 30 cuts       |                                          300 → 19 |                      60.0 → 55.9 |                         18 → 483 ms |                     4.6 → 27 |
| 1,000 clips   |                                        4,521 → 18 |                      41.0 → 39.0 |                        495 → 433 ms |                      42 → 33 |

Requests were counted through the end of the playback sample. Each row is one run per build. The 1,000-clip comparison used the same renderer bundle to isolate the preview request change. Machine load varied substantially, and the renderer itself ran at 41.9 and 43.3 animation callbacks/s in the 1,000-clip runs. These runs establish the request reduction. The 60 Hz cadence target is still open at this scale.

## Footage pipeline

On November 15, 2026, both [footage pipeline](architecture.md#footage-pipeline) settings ran on the same production build of this change, alternating, on a private server: installed Chromium 155 at 1720x1050 on the RTX 5060 (ANGLE Vulkan), muted, with the machine shared with other work and DaVinci Resolve holding 4.5 of the GPU's 8 GB. Every source frame carries its number in 16 blocks along the top, and a picture counts only when a screencast frame shows a new number. The interview is `interviewWorkload` with a 60 s 1080p30 file at 8 Mbit/s and a 1 s GOP: ten cuts that each jump back a second in one file, four b-roll clips from a 720p file over them, music and four titles. The 400-clip timeline is `timelineWorkload(400)` over a 720p30 copy with a 1 s GOP: 190 linked 2.5 s cuts and 20 titles. Playback was measured headed (headless halves the clock with this much media), with `requestVideoFrameCallback` in the preview for HyperFrames and the pipeline canvas's draws for the pipeline; HyperFrames' count includes both pictures where b-roll overlaps the interview. Its gaps are the callbacks' times, which can land a display frame early or late of the picture itself (see [Cutroom vs HyperFrames Studio](#cutroom-vs-hyperframes-studio)), so they can overstate HyperFrames' gap p95.

| Ranges over 2 runs                                   |     Interview, off |      Interview, on |       400 clips, off |      400 clips, on |
| ---------------------------------------------------- | -----------------: | -----------------: | -------------------: | -----------------: |
| New pictures per second while dragging the ruler     |          28.1-28.4 |          28.5-29.0 |              8.6-8.7 |          29.0-29.5 |
| Playhead positions per second in the same drag       |          29.3-29.4 |          29.2-29.7 |            22.8-25.0 |          29.0-29.8 |
| Pointer to picture, median / worst                   | 50-52 / 327-329 ms | 32-33 / 348-351 ms | 149-150 / 312-335 ms | 31-32 / 370-371 ms |
| W, key to final picture                              |         476-529 ms |          63-104 ms |          955-1347 ms |         144-230 ms |
| Undo of W                                            |         403-431 ms |           69-78 ms |           858-926 ms |         129-138 ms |
| X (lift)                                             |           60-86 ms |           32-35 ms |           231-381 ms |           32-35 ms |
| Undo of lift                                         |           78-85 ms |           53-54 ms |           206-211 ms |           84-87 ms |
| Frame step, median / p95 (30 steps, 0 wrong frames)  |         63 / 79 ms |         40 / 95 ms |           64 / 75 ms |         26 / 70 ms |
| J (reverse 1x): new pictures per second, gap p95/max |     29.9, 51/59 ms |     29.5, 38/70 ms |       29.2, 59/85 ms |     29.6, 37/39 ms |
| L L (2x): new pictures per second, gap p95/max       |     30.9, 66/69 ms |     46.1, 34/40 ms |       26.0, 68/87 ms |     56.3, 30/38 ms |
| 1x playback, headed: pictures per second             |          28.4-41.5 |          28.7-30.0 |            29.8-29.9 |               30.0 |
| 1x playback, headed: gap p95 / max                   |   38-55 / 54-77 ms |  39-41 / 86-201 ms |     40-42 / 56-67 ms |      39 / 44-46 ms |

Every picture shown while dragging was a frame the playhead visited, and the resting frame was exact in every run. The worst pointer-to-picture time in each run is the first picture of the drag. With the pipeline on, every playhead position the drag produced got a picture; the drag itself delivered about 29 positions a second in this harness, so that is the ceiling here, not the pipeline (a draw took 12 ms at the median).

### Memory

Measured again after #189 on the same 8 s drag across the whole 400-clip timeline at Fit, as the proportional set size (PSS) of every renderer process, with the browser launched and driven over a bare DevTools connection (Runtime and Input only). Playwright's Network domain makes the renderer keep fetched response bodies, which added up to about 200 MB to the pipeline's process, so Playwright runs overstate it. Installed Chromium 155 launched directly (the `/usr/bin/chromium` wrapper loads the user's extensions), and the Electron 45 desktop app (`dist-desktop/main.cjs`) with its own data directory, on a shared machine.

| Renderers after the drag (PSS) |                    Chromium |                 Electron 45 |
| ------------------------------ | --------------------------: | --------------------------: |
| Pipeline off                   |                      878 MB |                      931 MB |
| Pipeline on, browser converts  | 915-928 MB (editor 687-689) | 900-914 MB (editor 706-714) |
| Pipeline on, YUV planes        | 431-443 MB (editor 186-187) | 414-453 MB (editor 202-235) |

A Chromium memory dump of the editor's process before the change put 508 MB in `cc/image_memory`, the canvas image cache that `texImage2D(VideoFrame)` fills, against 99 MB in the decoders' frame pools. Skipping the upload alone took the process from 874 MB to 381 MB. Copying a frame's planes out took 0.2 ms at the median and 0.9 ms at worst during 1x playback of the 400-clip timeline.

The first measurement, below, read resident memory through Playwright, so its numbers are not comparable with these.

After an 8 s drag across the whole 400-clip timeline at Fit, the browser's renderer processes held 3,286 MB with the pipeline off (the preview's process 3,081 MB, with 103 video and 103 audio elements loaded) and 958 MB with it on (the preview's process 169 MB with no video and one audio element loaded; the editor's process 733 MB, of which decoded frames are at most 192 MB; the rest was later traced to the canvas image cache, above, not the decoders).

The shortfalls above (W on the 400-clip timeline, and stalls where b-roll stops covering the interview) are measured again below.

### Playback and edits

On November 16, 2026, against #189 and later, with the same workloads, the bare DevTools driver from Memory above, and headed windows (X11, so a window the desktop does not show still paints). Installed Chromium 155 and the Electron 45 desktop app, each against the same private server, on a shared machine (load average 2 to 26 during the runs). Main's pipeline is the build before the lookahead and decoder changes. Playback starts at 5 s and runs 46 s on the interview and 20 s on the 400-clip timeline; a picture is a canvas draw with a new frame. W and undo are timed from the key to the first canvas draw whose burned-in number is the expected frame, at four playheads per timeline.

| Ranges                                     |       Chromium, main |       Chromium, now |                   Electron, main | Electron, now |
| ------------------------------------------ | -------------------: | ------------------: | -------------------------------: | ------------: |
| Interview 1x: pictures per second          |            16.1-29.5 |           29.4-29.9 |                        24.0-29.4 |     29.4-29.7 |
| Interview 1x: gap p95 / max                | 49-274 / 200-1342 ms |   35-38 / 67-160 ms |                49-66 / 94-983 ms |    35 / 83 ms |
| 400 clips 1x: pictures per second, max gap | 29.2-29.4, 68-118 ms | 29.3-29.5, 67-68 ms |             29.0-29.9, 69-103 ms |   29.3, 68 ms |
| W, interview                               |             39-75 ms |             9-19 ms |                         35-77 ms |      10-18 ms |
| W, 400 clips                               |           103-227 ms |            27-32 ms |                        55-158 ms |      21-27 ms |
| Undo of W, interview                       |             41-61 ms |            26-33 ms | 41-61 ms, one 1059 ms, one never |      25-34 ms |
| Undo of W, 400 clips                       |            90-144 ms |            75-88 ms |                        83-105 ms |      65-93 ms |

HyperFrames' own playback of the interview, headed in Chromium through Playwright on the same machine, gave 36.9-37.1 pictures per second (both pictures where b-roll overlaps the interview count), gap p95 40-53 ms and max 130-167 ms. Two frames at 30 fps is 67 ms.

What changed: lookahead prepares every clip that comes into view, including one a clip above stops covering, and at rest the next clip to come into view, so W finds its frame decoded. Main's stalls came mostly from its decoders: the frames a decoder kept centred on the furthest frame playback had asked for and never moved back, so after playback restarted earlier in a file each new frame was evicted as it arrived, and a frame the decoder wrongly took to be in flight was waited for by feeding the rest of the file (8.3 s once). After undo, most of the remaining time is the editor's: its timeline view arrives 20-26 ms after the key on the interview and 63-137 ms on the 400-clip timeline, and the pipeline draws 17-43 ms after that.

### Scheduling playback decode

Playing in Electron revealed holds while the transport and compositor kept running. On a cold 30-cut OBS edit, one canvas hold lasted 483 ms with both decoder lanes busy. In a trial that forced low-latency decoding of a finished 1080p H.264 proxy from a 4K60 HEVC source, the canvas held for about 970 ms while the renderer still ran at 59.8 animation callbacks/s. The lane for the current shot submitted the next visible frame 427 ms into the gap and returned it 495 ms later. The spare lane spent 711 ms flushing work ahead of a cut.

Lookahead used to queue a whole range of pictures ahead of the next draw. It now queues one missing picture at a time, so a draw can go ahead of the remaining lookahead. The decoder gives a target already in flight a chance to come out before feeding more samples. In a deterministic queue replay, 48 prefetched frames used to finish ahead of an unrelated picture request. Four already submitted frames finish ahead of it now.

Electron 45.2.3, Wayland at 60 Hz, one 30-second warm pass per build at each size. Both timelines used the same 1080p60 H.264 editing proxy of an OBS recording. A hold is an interval over 25 ms between sampled canvas updates.

| Warm edit   | Samples submitted, before → after | Decoder flushes, before → after | Canvas updates/s, before → after | Holds, before → after | Longest hold, before → after |
| ----------- | --------------------------------: | ------------------------------: | -------------------------------: | --------------------: | ---------------------------: |
| 30 cuts     |                     2,562 → 2,307 |                           5 → 0 |                      60.0 → 60.0 |                 1 → 2 |                   33 → 33 ms |
| 1,000 clips |                     2,698 → 2,318 |                           6 → 0 |                      55.5 → 58.6 |               99 → 13 |                 153 → 250 ms |

The shared machine's load was lower on the second run at both sizes. At 1,000 clips the renderer's animation callbacks ran at 55.8 and 58.8/s. The 250 ms canvas hold matched a 250 ms gap in renderer callbacks. The 1,000-clip editor still missed 60 Hz.

### Real footage

On November 16, 2026, the pipeline was checked against HyperFrames on camera, phone and screen footage: the owner's own recordings (a DaVinci Resolve 1080p60 MOV render with a timecode track, a vertical Resolve MOV, a full-range MP4 with an ICC profile, a 60 fps screen recording at 1916x1074, an OBS HEVC recording), and ffmpeg stand-ins with numbered frames for what was missing. Parity is the e2e test's comparison, the viewer with and without the pipeline at nine frames across two cuts, headless; the export tolerance is a mean difference under 4/255 and a bias under 1.5/255. Playback, scrub, steps and edits were measured headed in Chromium 155 through Playwright (X11), on a four-cut 1080p composition of one file, with renderer memory as the proportional set size after a drag (Playwright's Network domain inflates the pipeline's side, as above).

| Footage                                          | Drawn by                                             | Parity, mean / worst bias | 1x playback on: pictures/s, gap p95/max | Off          | Step, median / p95 | W / undo   |
| ------------------------------------------------ | ---------------------------------------------------- | ------------------------: | --------------------------------------: | ------------ | -----------------: | ---------- |
| H.264 4K60, 40 Mbit/s, 2 s GOP                   | pipeline                                             |                 2.7 / 0.3 |                         43.1, 66/260 ms | 49.8, 34/84  |        18 / 227 ms | 13 / 27 ms |
| H.264 1080p30, 4 s GOP with B-frames             | pipeline                                             |                 2.0 / 0.3 |                          30.0, 34/94 ms | 30.0, 50/84  |          7 / 82 ms | 10 / 19 ms |
| Phone portrait, 90° matrix (also 180°, 270°)     | pipeline                                             |                 0.6 / 0.2 |                          29.3, 50/66 ms | 29.9, 50/83  |          9 / 33 ms | 31 / 18 ms |
| Variable frame rate, 1/60 and 1/20 s frames      | pipeline                                             |                 2.0 / 0.3 |                          30.0, 35/50 ms | 21.4, 83/100 |          8 / 31 ms | 13 / 25 ms |
| Resolve 1080p60 MOV (real)                       | pipeline                                             |                 2.4 / 0.3 |                          60.2, 18/18 ms | 51.2, 34/84  |          7 / 10 ms | 12 / 18 ms |
| Resolve vertical MOV (real), open GOP            | pipeline                                             |                 0.6 / 0.4 |                          30.2, 34/35 ms | 29.8, 50/84  |         7 / 102 ms | 11 / 18 ms |
| Screen recording, 60 fps, 1916x1074 (real)       | pipeline                                             |                 1.4 / 0.2 |                          58.3, 18/34 ms | 49.3, 34/84  |          7 / 79 ms | 10 / 18 ms |
| Full range: ICC (real), bitstream tags, EBU colr | pipeline (EBU through the browser)                   |                 0.9 / 0.4 |                                       - | -            |                  - | -          |
| H.264 High 10, SDR                               | pipeline, through the browser                        |                 0.2 / 0.1 |                                       - | -            |                  - | -          |
| Trimmed MP4 (edit list into a GOP), audio first  | pipeline                                             |                 0.4 / 0.1 |                                       - | -            |                  - | -          |
| HDR: HLG or PQ in MP4 `nclx`, MOV `nclc`, VUI    | HyperFrames, "Wide-gamut and HDR video"              |                         - |                                       - | -            |                  - | -          |
| Delayed start (empty edit)                       | HyperFrames, "edit list delays"                      |                         - |                                       - | -            |                  - | -          |
| HEVC 8 and 10-bit (stand-ins, OBS recording)     | pipeline, from its [editing proxy](#editing-proxies) |                         - |                                       - | -            |                  - | -          |
| Fragmented MP4, audio-only file, MKV             | HyperFrames                                          |                         - |                                       - | -            |                  - | -          |

Chromium 155 and Electron 45 on Linux decode no HEVC, in `<video>` or WebCodecs, so HEVC showed no picture with or without the pipeline until [editing proxies](#editing-proxies). Moving the ruler, the pipeline drew 57 to 60 new pictures a second of the 60 positions the pointer gave it, for every kind. Memory after the drag was 1,460 MB with the pipeline and 2,000 MB without on 4K60; on the 1080p files of one source it was 20 to 80 MB higher with the pipeline, which only saves memory once many clips would each load a `<video>`.

Before the fixes measured here, rotated phone video drew sideways (mean difference 121 to 218), HDR in a MOV and HDR named only in the bitstream drew untone-mapped (bias 26 and 18), Android's full-range EBU footage drew 8/255 too little blue, a delayed edit list drew the wrong frames, and Resolve's MOVs, which write negative composition offsets in a version 0 `ctts`, showed the previous frame for one in two or three frames, then stalled on the open GOP's B-frames once their times were read right. 4K60 played at 2.3 pictures a second: low-latency decoding ran at 94 fps there against 166 with frame threading, and the two lanes fell behind each other. On the 400-clip timeline, frame threading measured the same as low latency (29.6 pictures a second, steps 31 / 54-104 ms against 29-31 / 105-107 ms, W 39 ms, undo 96-102 against 100-165 ms).

In that comparison the 4K60 decoders produced about four frames for each one drawn. Cutroom leaves playback tracks above the 1080p pixel budget with HyperFrames, clip by clip. At an x264 open GOP's leading B-frames, a seeking `<video>` shows the keyframe after them and the pipeline shows the frame the file's timestamps name, as the export does; the e2e test checks those frames by number.

### Linux hardware decoding in Electron

On November 20, 2026, Electron 45.2.3 with Chromium 156 ran on an RTX 5060 (driver 615.78.08) under Hyprland. A muted WebCodecs probe decoded nine seconds of synthetic H.264 High at each resolution in a fresh profile. DevTools `Media` events recorded the selected decoder and whether it was a platform decoder. Every supported configuration decoded all 540 frames. Stock Electron selected `FFmpegVideoDecoder` even with `hardwareAcceleration: "no-preference"`, and rejected `"prefer-hardware"` at both resolutions.

| Electron decode configuration            | Decoder            | Output | 1080p60 burst, frames/s | 4K60 burst, frames/s |
| ---------------------------------------- | ------------------ | ------ | ----------------------: | -------------------: |
| Stock Wayland, prefer software           | FFmpegVideoDecoder | I420   |                     211 |                  255 |
| NVIDIA VA-API, Wayland, prefer hardware  | VaapiVideoDecoder  | NV12   |                     645 |                  363 |
| NVIDIA VA-API, XWayland, prefer hardware | VaapiVideoDecoder  | BGRA   |                     732 |                  484 |

The candidate used ANGLE OpenGL, `AcceleratedVideoDecodeLinuxGL`, `VaapiOnNvidiaGPUs`, and `AcceleratedVideoDecodeLinuxZeroCopyGL`, with the GPU blocklist and driver workarounds bypassed for the probe and the NVIDIA libva driver's direct backend. It kept Cutroom's `disable-gpu-memory-buffer-video-frames` switch. Chromium documents its NVIDIA VA-API option as experimental. [Chromium VA-API documentation](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/docs/gpu/vaapi.md)

The same 4K60 clip then ran for 30 seconds in the desktop editor on a 60 Hz display, with 30 three-second cuts. The size guard was bypassed in the test. The trace counted canvas frame changes sampled on animation frames and logged the decoder selected by WebCodecs. These are canvas updates, a measure upstream of display presentation. The shared machine's one-minute load ranged from 11 to 37 across the runs.

| 4K60 editor path                                             | Canvas updates/s | Timeline advanced | Result                                                                                  |
| ------------------------------------------------------------ | ---------------: | ----------------: | --------------------------------------------------------------------------------------- |
| Stock Wayland, software decode                               |             24.7 |            30.0 s | The canvas was held up to 634 ms                                                        |
| NVIDIA VA-API with Wayland zero-copy                         |              7.5 |            26.0 s | GPU process exited, the drawing context was lost, and the decoders repeatedly restarted |
| NVIDIA VA-API, Wayland without the explicit zero-copy option |              8.4 |            29.2 s | WebCodecs reported decoding errors and the pipeline fell back                           |
| NVIDIA VA-API, XWayland                                      |              6.6 |            29.8 s | GPU uploads repeatedly failed to find the decoded image                                 |

Software was already fast enough to decode all 540 frames when the probe fed them at 60 per second. In the editor, two software decoders accepted 7,312 chunks for 808 canvas updates in the same 30-second window. Decoder throughput alone leaves that extra work and the compositor's cost in the playback path. Keep the current software decode configuration and the raw 4K guard.

## Footage plan reads

Every edit makes the editor read the timeline's footage plan again (`GET /pipeline`). At 1,000 clips most of that read went to Lightning CSS: the plan parsed each clip's inline style up to five times, though the clips share a handful of styles. Each distinct style is now parsed once and kept, shared with the direct export's plan and the timeline projection, so an edit parses only the styles it wrote. `tests/pipeline-plan-styles.test.ts` fails when planning 300 clips with two styles parses more than a few. Planning the 300 clips parsed 1,505 styles before.

Measured on November 27, 2026 on a shared machine under load, three runs alternating with `main` on the numbered camera fixture. The plan rows are the fastest of 12 plans per run, as a range over the runs. The other rows are a ripple delete or a ripple trim through the API routes followed by the editor's timeline, changes and footage plan reads, the median of eight edits per run, then the median of the three runs.

| Clips |                         |     Before |    After |
| ----: | ----------------------- | ---------: | -------: |
|   100 | Plan                    |   14–18 ms |   6–8 ms |
| 1,000 | Plan                    | 132–144 ms | 35–40 ms |
|   100 | Ripple delete and reads |      67 ms |    58 ms |
|   100 | W and reads             |      79 ms |    52 ms |
| 1,000 | Ripple delete and reads |     333 ms |   237 ms |
| 1,000 | W and reads             |     295 ms |   233 ms |

## Editing proxies

Measured on November 16, 2026, on the owner's machine (16 threads, RTX 5060, FFmpeg 9.0), through the media service's own job, from ffmpeg stand-ins with grain at OBS-like settings (x265, a keyframe every 2 s, two B-frames, BT.709, AAC). CPU is the job's processes' user time.

| Source, one minute                             | NVENC: time, CPU | libx264: time, CPU | Proxy, NVENC / libx264 |
| ---------------------------------------------- | ---------------: | -----------------: | ---------------------: |
| HEVC 1080p30, 8-bit, 12 Mbit/s                 |      4.0 s, 15 s |       10.5 s, 58 s |         90 MB / 113 MB |
| HEVC 2160p30, 10-bit, 40 Mbit/s, made at 1080p |     12.0 s, 73 s |      14.1 s, 116 s |          71 MB / 57 MB |

Decoding 4K HEVC is most of the work: NVDEC saved 3 s of the 16 a minute took before the decoder's threads went from four to six, so decoding stays on the CPU, where every frame takes the same path as the export's. Eight threads made it 10.8 s at 5.5 cores. CQ 21 made 115 MB a minute at 4K for no picture the viewer can show; CQ 25 is about libx264's CRF 20.

Every frame's burned-in number and presentation time matched the source's in the proxy: HEVC 1080p and 4K, 8 and 10-bit, variable frame rate, NTSC HEVC in Matroska (on the source's millisecond clock; FFmpeg's default had snapped it to 1001/30000 steps, up to 0.4 ms off), ProRes 422 at 23.976 and DNxHR at 29.97. Exports of the same timelines carried every frame's number too, since they read the source.

Colour, Chrome drawing the proxy against FFmpeg's decode of the export at three frames: 8-bit 1080p HEVC differs by 3.6/255 on average with at most 0.4/255 bias, within the export suite's 4 and 1.5. 10-bit 4K differs by 4.3/255 with up to 2.5/255 bias: an 8-bit copy of a 10-bit picture alone measures 0.7/255 more red, even encoded losslessly with any dither, and Chrome's drawing of a downscaled picture adds about one more.

Before and after, on a fresh project of one 10 s HEVC 1080p30 clip, headed in Chromium 155 (X11):

|                      | Before                                  |             After, HyperFrames |                 After, pipeline |
| -------------------- | --------------------------------------- | -----------------------------: | ------------------------------: |
| Picture              | never; "did not draw the frame in time" |            4.9 s after opening |                           2.9 s |
| 1x playback, 3 s     | no picture                              | 88 of 90 frames, all different | 83 pictures sampled every 10 ms |
| Step, median / max   | -                                       |                     31 / 33 ms |                       4 / 16 ms |
| Ruler drag, 61 moves | no picture                              |           63 stand-in pictures |                     61 pictures |

A minute of 4K 10-bit HEVC shows "Preparing footage" 1.7 s after opening and its picture after 17 s. Before one editing proxy could run beside a filmstrip, the same clip waited 28 s for its filmstrip first.

On one of the owner's OBS recordings (HEVC Main, 1080p60, 17.4 minutes, in Matroska, checked locally and deleted), NVENC made the proxy in 93 s (5.4 s a minute, 25 MB a minute) and libx264 in 140 s (19 MB a minute). All 62,509 frame times matched the recording's, and sampled frames differed from it by 0.2/255 on average. In the editor the clip played 86 pictures in 3 s through the pipeline, with 30 ms steps.

### HEVC playback proxy size

An opaque SDR source that uses an editing proxy, such as HEVC, ProRes or DNxHR, can use GPU footage playback when its finished proxy fits the pipeline's 2,073,600-pixel budget. The pipeline reads the actual dimensions from the MP4 track before configuring WebCodecs. Pending proxies can still play from pieces in HyperFrames, and raw 4K H.264 continues to play there.

On November 20, 2026, Electron 45.2.3 played 30 seconds of a 3840 × 2160, 60 fps composition on a 60 Hz Wayland display. The synthetic source was 4K60 HEVC. The edit had 30 graded cuts and chapter titles. The pipeline server plan classified 0 video clips as drawable before the size change and 30 after. DevTools recorded a 1920 × 1080 H.264 decoder configuration in the running editor after the change. The display capture read the source's burned-in frame numbers.

| Playback path                                 | Pictures/s observed on screen | Gaps over 25 ms | Longest gap | Potentially missed capture refreshes |
| --------------------------------------------- | ----------------------------: | --------------: | ----------: | -----------------------------------: |
| Native, warmed media and renderer             |                          58.0 |              54 |       67 ms |                                    1 |
| GPU, warmed media and renderer                |                          59.6 |               9 |       67 ms |                                   11 |
| GPU, fresh profile, ancillary media on demand |                          58.9 |              23 |      167 ms |                                   14 |

The one-minute machine load at the end of playback was 9.3 native, 8.8 for the warmed GPU run and 12.4 for the on-demand run. The editing proxy was finished for every pass. Warmed media also included the filmstrip and scrub proxy. The capture can miss a refresh, which lowers the observed picture rate and can add a gap. Compositor feedback showed 59.7 and 58.2 picture updates/s for the warmed and on-demand GPU passes. The earlier 14.1-second hold did not recur. The separate decoder scheduling test reproduced a shorter hold while the clock advanced and reduced it from 967 ms to 33 ms. [Decoder scheduling measurements](https://github.com/AksharP5/cutroom/pull/361)

On November 21, three fresh Electron profiles replayed the [prepared 4K HEVC scenario](#4k-sources-and-editing-proxies) on the same 60 Hz Wayland display. The 30-cut edit had six titles and a muted music bed. Each 30-second playback window used the finished 1080p editing proxy, with the filmstrip and scrub proxy ready before opening. The calibration recovered 269 of 270 expected pictures and all six deliberate holds. All three playback windows passed the capture checks.

| Run | Screen pictures/s | Gaps over 25 ms | Longest gap | Trailing hold | Pictures at risk from capture gaps | Machine load |
| --- | ----------------: | --------------: | ----------: | ------------: | ---------------------------------: | -----------: |
| 1   |             56.86 |              92 |    50.07 ms |       8.73 ms |                                  0 |         3.94 |
| 2   |             53.80 |             183 |    50.42 ms |       0.12 ms |                                  0 |         4.67 |
| 3   |             57.63 |              70 |    50.03 ms |       0.18 ms |                                  0 |         3.18 |

The original 14.1-second hold occurred at a machine load of 18.4. These repeats ran at 3.18 to 4.67, and the cause of that earlier freeze remains unverified.

### Long recordings, piece by piece

The whole file used to be made before the clip played, so that recording showed "Preparing footage" for 95 s. Now the proxy is made in pieces of about four seconds that play as each is made, the piece under the playhead first. Measured on November 16, 2026, headed in Chromium 155 (Wayland), on a fresh project of one clip, the playhead moved with the timecode entry once the viewer reported ready. Two clips: a 15-minute HEVC 1080p60 stand-in (NVENC, a keyframe every 4.2 s, two B-frames, millisecond times in Matroska, a frame number in blocks along its top, read off the viewer), and the 17.4-minute recording above. Scrub proxies and filmstrips were made alongside, as in use.

| 15-minute stand-in, footage pipeline off        |               Before |                                             After |
| ----------------------------------------------- | -------------------: | ------------------------------------------------: |
| "Preparing footage" on screen                   |               83.7 s |                                             2.7 s |
| Viewer ready                                    |                6.1 s |                                             4.0 s |
| Exact frame at 10:00, after moving there        |               76.9 s |                                             1.2 s |
| Playing on from 10:00, 3 s                      |           after 77 s | at once: frames 36,000 to 36,181, each sample new |
| Exact frame after moving to 3:20, 14:00, 7:30.5 | after the whole file |                                   1.3, 1.1, 1.2 s |
| Proxy finished                                  |                 87 s |                                              89 s |

With the footage pipeline on, the same steps took 3.7 s to ready, 1.3 s to the frame at 10:00 and 1.2 s for each move; HyperFrames draws the clip from its pieces until the proxy is finished, then the pipeline draws it. On the recording, the viewer was ready in 4.0 s against 6.0 s, the picture at 10:00 came 1.3 s after moving there against 91 s, each far move took 1.2 to 1.5 s, and the proxy was finished at 102 s against 101 s. All 62,509 of its frame times matched the recording's again, and frames on both sides of a cut differed from the recording by 0.17 to 0.21/255.

A piece of 1080p60 takes 0.35 s with NVENC once a run has started; starting a run costs about 0.5 s more, most of it NVENC's, plus decoding from the source's keyframe before the cut. Planning reads only the packets: 0.3 s for the recording. One run makes pieces as fast as the whole-file encode did (10.6 s against 10.9 s for two minutes), and joining them into the finished file took 3 s for 15 minutes.

While the proxy is made, its pieces take as much disk as the finished file will; the finished file is written beside them and they are removed 30 s later, so for a moment a recording's proxy takes twice its size.

Once it has jumped to a later piece, Chromium's HLS player shows the frame nearest a paused seek, where an MP4 shows the frame at or before it. The viewer seeks a quarter of a frame into each frame, where both show it; see Frames on a millisecond clock, below.

## Frames on a millisecond clock

On November 16, 2026, a 60 fps timeline over 60 fps recordings on Matroska's millisecond clock, as OBS writes them: half a second from 2 s in, stepped one frame at a time with the arrow key, each picture read by the number burned into it and compared with the frames an MP4 export of the same timeline wrote (`e2e/frame-rounding.spec.ts`, installed Chromium 155, headless).

| Frames matching export, of 30   | Before | After |
| ------------------------------- | -----: | ----: |
| HEVC, pipeline off (proxy)      |     15 |    30 |
| HEVC, pipeline on               |     20 |    30 |
| H.264 in Matroska, pipeline off |     15 |    30 |

Before, a step left the previous picture up at every other frame (HyperFrames' runtime does not move a paused video for less than 20 ms, and a 60 fps frame is 16.7 ms), and the pipeline and the finished proxy showed the frame before wherever the millisecond clock rounded a frame's start up. A wider matrix through the viewer, against direct exports, matched at every frame after the change: 30 and 29.97 fps sources on 60 and 30 fps timelines, 59.94 fps on 60 (where the two grids drift apart) and on 59.94, 60 fps on 30, a clip starting at 7.123 s, MP4 sources on a millisecond clock through the pipeline, and frames 24,000 to 24,011 of a seven-minute HEVC recording while its proxy was still in pieces, with the pipeline off and on.

## Playback start

On November 23, 2026, Space on a parked playhead could take seconds to show a moving picture on a busy machine with the footage pipeline on. The parked frame is decoded as a seek: the decoder is fed up to it and flushed, and the flush ends its run. The first played frame was then decoded again from its keyframe, up to a GOP of 1080p or 720p frames on the start path. The pipeline now decodes the next frames on from the parked frame while it rests, as it already did with an edit point selected.

Headless Chromium on the real GPU (`CUTROOM_E2E_GPU=1`), the generated dialogue timelines with 720p camera files (a keyframe every 120 frames), four plays per run from different shots, main and the change interleaved. Busy is two pinned cores beside two busy loops. Times are from the Space keydown; the screen column reads the burned-in frame number from a CDP screencast. Median and worst:

| Timeline, machine | Build  | Clock starts | First new frame painted | First new frame on screen | Longest paint gap in the first 2 s |
| ----------------- | ------ | -----------: | ----------------------: | ------------------------: | ---------------------------------: |
| 100 clips, idle   | main   |     56 / 158 |                58 / 383 |                  72 / 430 |                           56 / 378 |
| 100 clips, idle   | change |      46 / 83 |                 46 / 84 |                  60 / 100 |                            44 / 82 |
| 100 clips, busy   | main   |    138 / 282 |             262 / 1,394 |               347 / 1,569 |                        714 / 1,386 |
| 100 clips, busy   | change |    121 / 299 |               122 / 303 |                 148 / 366 |                        475 / 1,033 |
| 1,000 clips, idle | main   |    112 / 156 |               112 / 157 |                 136 / 179 |                          111 / 155 |
| 1,000 clips, idle | change |     98 / 142 |               100 / 143 |                 120 / 165 |                           98 / 139 |

With the change the first new frame is painted within a few milliseconds of the clock starting. At 1,000 clips the picture already waited on the clock, which starts 100 to 160 ms after the key while the editor's main thread is mostly idle; that wait is unchanged. On a busy machine, decoding can still fall behind the clock later in the first two seconds.

`bun run test:perf --grep 'deep in its GOP'` parks 100 frames past a keyframe on the 100-clip timeline, throttles the CPU four times, presses Space, and times the first pipeline paint of a later frame from the clock's first step. Over two runs each, main's per-play times were 1,513 to 2,721 ms there, with the real GPU and with SwiftShader; the change's were 1.9 to 7.8 ms. The gate allows 200 ms at the median of three plays.

## Footage lookahead during frame steps

Measured November 17, 2026 against `fba38c8b`, production builds in headless Chromium 155 on Linux, footage pipeline explicitly enabled. Each 400/500-clip workload uses `scripts/timeline-performance.ts`: linked cuts from one 60-second 640 × 360 H.264/AAC source and 20 titles in a 1080p30 composition. The source carries a binary frame number along its top. The viewer was ready and its media warmed before 16 forward and 16 reverse arrow-key steps, 125 ms apart, from timeline frame 3000. Three runs of each build and size were interleaved, with the final pair reversed. Browser and media workloads ran one at a time.

| Median across three runs                                |   Before |    After |
| ------------------------------------------------------- | -------: | -------: |
| 400 clips, one lookahead query                          |   2.7 ms |   0.2 ms |
| 500 clips, one lookahead query                          |   3.7 ms |   0.2 ms |
| 400 clips, all 32 queries                               |  90.6 ms |   6.0 ms |
| 500 clips, all 32 queries                               | 128.2 ms |   6.4 ms |
| 400 clips, main-thread task time during the interaction | 797.7 ms | 720.1 ms |
| 500 clips, main-thread task time during the interaction | 863.6 ms | 744.0 ms |

Temporary `performance.measure` calls included query setup and result construction; they were removed after measurement. Main-thread time is CDP `TaskDuration`, sampled around the complete interaction and its 700 ms settling period. Lookahead prepares one document-order map, disabled-track set and list of video intervals for its inclusive window instead of rebuilding them at every frame. Ownership and transition partners still inspect the whole timeline, and transition/covering calculations still run frame by frame. There is no retained query cache.

The CPU reduction did not establish a general picture-latency improvement. Median first-picture latency in the three 400-clip runs ranged 37.7 to 42.7 ms before and 36.5 to 42.4 ms after; at 500 clips it ranged 40.2 to 43.9 ms before and 41.0 to 42.6 ms after. Pictures were read from composited screencasts after measurement, using the burned-in frame numbers rather than the canvas's requested-frame attribute. Every one of the 384 steps showed the expected source picture before the next input. Two additional matched 500-clip runs in each build crossed a cut in both directions from timeline frame 3070; all 128 pictures also matched. No long tasks occurred in these runs. Cold project opening was 1.4 to 2.0 seconds across both builds; that fixture warms filmstrips and peaks first, so it is not a cold-media benchmark.

This improves synchronous lookahead work when the footage pipeline is on. It does not establish a playback-rate or memory improvement, and does not change the setting's default, classification, decoders, clock or HyperFrames confirmation. To reproduce the interaction manually, enable the footage pipeline, open the same generated workload, type `00:01:40:00`, and alternate 16 Right and 16 Left inputs at eight inputs per second. The cut-crossing variant starts at `00:01:42:10`.

## Punch-ins on the footage pipeline

A punch-in's stylesheet sets `perspective` on `<html>`, which the pipeline used to refuse for the whole timeline, so one punch-in sent every frame back to HyperFrames. The pipeline now accepts the region sheet that matches the saved clips and draws each zoom on the canvas as a crop of its box scaled to fill the frame ([architecture](architecture.md#footage-pipeline)).

Measured December 8, 2026 on `d09ed6e2` and the change, production builds in headless Chromium on the RTX 5060 (`--use-angle=gl`), 1720x1050, muted. The timeline is the 1,000-clip one in [Frames in hand after a click](#frames-in-hand-after-a-click), on the 10 s GOP with its scrub proxies made, plus one punch-in. Each run clicks the ruler at 12 places, steps Right three times and Shift+Right once after each click; two interleaved runs per build, each starting and ending at a one-minute load of 8 or less. Times are from the input to the screencast picture, as the two runs' medians and, in brackets, their 95th percentiles, ms:

| Input                    |    Before: pipeline off |            After: pipeline on |
| ------------------------ | ----------------------: | ----------------------------: |
| Click, first new picture | 353 to 354 (526 to 529) | 44 to 45 (52 to 54), stand-in |
| Click, exact frame       | 353 to 354 (526 to 529) |       433 to 446 (670 to 675) |
| Frame step               | 292 to 299 (524 to 545) |           21 to 23 (28 to 33) |
| One-second step          | 326 to 327 (520 to 534) |           75 to 86 (86 to 91) |

The exact frame after a click comes about 85 ms later on the pipeline, which decodes from the keyframe, while the stand-in shows the frame at once. Screenshots of a frame inside the punch-in differ from HyperFrames' picture by 0.15/255 on average.

## Frames in hand after a click

On long-GOP footage the first step after a ruler click could take as long as the click itself. Two things threw away frames the pipeline had already decoded. A parked frame was flushed out of its decoder, which ended the run, so the frames after it were decoded again from the keyframe. And over the shared frame budget, the lane drawn from least recently gave up all its frames first, even the next step's, while the other lane passed through hundreds of frames of the same GOP to prepare the next cut's opening. A decoder now feeds on until its frame comes out and keeps its run. Over budget, sources no recent draw used give up their frames first, then the frame furthest from where any lane is wanted goes.

Measured December 7, 2026 on `4be8bcbc` and the change, production builds in headless Chromium on the RTX 5060 (`--use-angle=gl`), 1720x1050, muted, footage pipeline on, at a 1-minute load under 5. The timeline has 1,000 clips: 470 linked cuts of a 25-minute 1080p30 H.264 take (7.4 Mbit/s, three B-frames, a keyframe every 10 s or, as a control, every 2 s), 30 four-second B-roll overlaps, eight music beds and 22 titles, with the scrub proxies made. Each run clicks the ruler at 12 places (held 90 ms), steps Right three times, Shift+Right, Left, then clicks nearby and steps Right 150 ms after its exact frame. Builds were interleaved, four runs each on the 10 s GOP and two each on the 2 s GOP; the 2 s rows were measured on the first revision; the later eviction changes do not change steps within one take. Times are from the input to the exact frame's paint on the pipeline canvas; the screencast's settled picture follows 15 to 30 ms later in both builds. Median / p95 / max, ms:

| GOP  | Input                     |          Before |           After |
| ---- | ------------------------- | --------------: | --------------: |
| 10 s | Click, full resolution    | 436 / 652 / 708 | 423 / 649 / 704 |
| 10 s | First step after a click  |   3 / 442 / 472 |       2 / 3 / 4 |
| 10 s | Later steps               |     2 / 15 / 34 |       2 / 3 / 4 |
| 10 s | Step back                 |       2 / 3 / 3 |       2 / 3 / 5 |
| 10 s | Step 150 ms after a click |  39 / 261 / 307 |       3 / 6 / 9 |
| 2 s  | Click, full resolution    | 174 / 216 / 216 | 179 / 216 / 216 |
| 2 s  | First step after a click  |  42 / 104 / 109 |       2 / 3 / 4 |
| 2 s  | Step 150 ms after a click |  38 / 116 / 122 |       2 / 3 / 4 |

The click itself still decodes from the keyframe: about 2 ms a frame for this 1080p take in Chrome's software decoder, so up to 300 frames on the 10 s GOP. Until then the scrub proxy's frame stands in, about 45 ms after the press. Each run's click median ranged from 405 to 448 ms on main and from 389 to 431 ms with the change. Pictures at rest are unchanged: screenshots of five parked frames deep in their GOP were byte-identical in both builds.

Playing 10 s from three places, nine plays per build on the 10 s GOP, the pipeline painted 30 frames a second in both. Main held the picture 55 to 97 ms at the same B-roll exit in three of the plays: the A-roll frames prepared for where V1 shows again were evicted before the exit, so the lane decoded them again from the keyframe. It held 13 more times in one play while the machine's load neared 5. The change held none. The screencast's distinct pictures per second stayed at 20 to 29 in both builds, and on the 2 s GOP too, while every frame was painted on the canvas on time. That points at headless capture rather than decoding; it was not checked headed.

### The right frame on screen after a click

A click's latency is the time until the right frame is on screen, with the time to full resolution beside it. On long-GOP footage the two differ by about 400 ms, and only the first is a wait the editor sees: the scrub proxy's picture of the same frame stands in while the source decodes from its keyframe. The proxy keeps every frame as a keyframe at 540 lines, about the size the viewer draws a 1080p picture at 1720x1050, so the step up to full resolution is hard to see.

On December 8, 2026, on `d09ed6e2` and the 10 s GOP timeline above, nine ruler clicks that changed the picture were read from their CDP screencast frames. The burned-in timecode in the first new picture after each click, drawn while the canvas reported a stand-in for that frame, equals the timecode in the frame at rest. Two runs of the 12 clicks, at a one-minute load of 4.3 to 5.9, median / p95 / max in ms:

| 10 s GOP, ruler click |      Run 1      |      Run 2      |
| --------------------- | :-------------: | :-------------: |
| Right frame on screen |  44 / 50 / 50   |  44 / 53 / 53   |
| Full resolution       | 443 / 688 / 688 | 463 / 673 / 673 |

## Clip versions

Switching a clip's versions in the viewer posts one message to the shown document, which toggles which version's host is marked shown and answers after its next frame. The time is from the pointer entering a row in the versions list to that answer, on November 18, 2026, with four GSAP scene versions of one title, Chromium 155 on the shared Intel Core i5-14400F with 32 GB RAM:

| Run                                   | Hover to picture, each switch |
| ------------------------------------- | ----------------------------: |
| Headed, hardware GPU                  |               15.3 to 19.7 ms |
| Headless, software compositing        |               35.5 to 38.6 ms |
| Headless e2e (`e2e/versions.spec.ts`) |               25.7 to 36.8 ms |

Headed, that is the one frame the document needs to draw at 60 Hz. Hovering the version already shown sends nothing.

Only one clip's versions are loaded at a time, and a clip holds at most 12, so the extra work is bounded by one clip's scenes, never the project's length. With the list open on that title, Chromium's processes held 1,204 MB against 1,130 MB before it opened (four scenes, three of them standing by), and the next document without them gives that back. The active version is the compiled one, so the viewer's picture with the list open matched the picture without it byte for byte in the e2e test.

### Footage and audio versions

The open list keeps the saved take, the shown take and the playable rows either side of it loaded, so moving one row or returning to the saved take finds its decoder open. Native preview parks the other media elements and drops their sources. GPU playback opens the eligible takes' sample indices and keeps a short decoder window for the shown take and its neighbours, borrowing the main decoder for the saved take. It asks for scrub proxies, which may need encoding, only for the shown take and its neighbours; a hovered row asks for its own. Before the first hover it warms only the next row, because a second decoder opening then slowed the first cold take by about 30 ms. The preview document that carries a clip's takes starts loading once the pointer has rested 150 ms on the clip's versions button. Passing over the button loads nothing. Leaving it, or closing the list, keeps that document until the next reload that happens anyway, with only the shown take loaded, so neither costs a preview load. The selected take requests its own frame before queuing lookahead. On a hover, a ready scrub proxy can use the export frame grid to draw the source frame while the original's index is still loading. If the source has no grid, the proxy uses the original's presentation index. The proxy decoder is temporary and the list releases the audition decoders and unused alternate source caches on close. Sound stays in the preview's existing audio graph, with a 10 ms gain ramp between takes.

Nine localhost `setVersion` requests over the timeline command endpoint took 34.1 to 89.6 ms, with a 43.2 ms median. Each request saved the picture and its linked sound in one history step. This measurement ends at the server response.

The first browser pass used headless Chromium 155 at 1720 × 1050 and four playable 1080p takes, including two In points from the same source file. A fifth take was too short and skipped warming. The timings start at the pointer event and end at the first Chromium screencast frame whose picture has the selected take's colour. PSS is the sum across Chromium processes.

| Playback | Hover median |    Hover range | PSS before opening | PSS with list open |
| -------- | -----------: | -------------: | -----------------: | -----------------: |
| Native   |      53.9 ms |   33.9–71.1 ms |            747 MiB |          1,124 MiB |
| GPU      |     128.1 ms | 111.3–310.4 ms |            793 MiB |          1,506 MiB |

The headed retest after limiting residency used the same single-slot fixture at 1720 × 1050. Each mode exercised nine hovers and three clicks without first hovering the target. Memory is Chromium PSS in MiB before opening the list, while comparing a take, and 300 ms after the version preview was replaced.

| Playback | Hover median (range) | Click median (range) | PSS before / open / closed |
| -------- | -------------------: | -------------------: | -------------------------: |
| Native   | 33.4 ms (31.6–128.1) |  24.8 ms (22.0–32.2) |            692 / 799 / 787 |
| GPU      |  22.5 ms (16.5–62.7) | 39.3 ms (27.6–127.9) |            788 / 998 / 950 |

The headed results exceed the 15–20 ms hover target. Jumping past the next playable row can require opening and seeking a new decoder. A click at a paused position outside the warmed frames can require decoding from a keyframe. A stand-in depends on the scrub proxy already being available, and the measurement includes Chromium compositing the resulting picture.

Set `CUTROOM_VERSION_EVIDENCE` to a scratch directory to record timings from `e2e/media-versions.spec.ts`. With `CUTROOM_VERSION_SCALE=100`, the fixture has 100 cuts, ten with four 1080p versions each. To measure the GPU path alone, set `CUTROOM_VERSION_SCALE=100 CUTROOM_VERSION_GPU=1 CUTROOM_E2E_GPU=1` and run `bunx playwright test e2e/media-versions.spec.ts -g 'footage versions audition'` after building the app. `CUTROOM_E2E_GPU` runs headless Chromium on the machine's GPU instead of SwiftShader. Avoid `--headed` on a shared desktop: Xwayland delivers the desktop's real pointer to the test window even on a hidden workspace, so a hover the test made can end when someone moves the mouse.

The runner starts capturing before opening the list for its first move to Wide. It then measures hovers after warmup, including jumps past the next cached row. `menuAgeMs` is time from opening the list to the gesture. `pictureMs` is time from the gesture to the expected image in the browser capture. A null `pictureMs` means the capture missed that image during its 800 ms window. The test still checks the final image before continuing. GPU results include WebCodecs decoders configured and explicitly closed in the editor frame, including footage playback, before opening, after closing, and across three more open and close cycles.

Three paired headed rounds on the 100-cut project, each running the version before and after warming both neighbours, measured the times below. Chromium ran on X11 at 1720 × 1050. Times are medians with ranges in milliseconds: the cold Wide hover once per run, the forward and reverse sequences nine times each per run, and the three saved clicks per run.

| Playback | Version |          Cold hover |           Forward |           Reverse |            Click |
| -------- | ------- | ------------------: | ----------------: | ----------------: | ---------------: |
| Native   | Before  | 496.6 (472.9–659.9) | 50.6 (30.9–135.9) | 76.6 (35.8–118.3) | 26.4 (16.1–33.2) |
| Native   | After   | 502.2 (421.0–527.1) |  44.7 (27.1–59.9) | 48.7 (29.9–111.8) | 20.2 (14.7–28.6) |
| GPU      | Before  | 160.8 (124.7–181.5) |  29.8 (11.3–89.2) | 54.1 (30.4–145.9) | 33.0 (21.0–54.2) |
| GPU      | After   | 127.6 (109.9–130.5) |  23.1 (12.4–33.6) |  34.7 (14.8–65.4) | 29.2 (15.3–35.6) |

A traced native run split the remaining time. A native cold hover waits for the preview document that carries the clip's takes. The list opens it, and in this test the pointer reaches Wide about 45 ms later, while the load takes about 350 ms. The test's click arrives with the pointer, so priming that document from the versions button cannot help it. In two runs that rested on the button for 500 ms before clicking, the same hover took 159.3 and 182.1 ms. The remainder is opening Wide's decoder, two rows from the saved take. Once a take is warm, about 10 ms passes before the editor handles the pointer, because the main thread is busy with playback, and the preview needs about 7 ms more to receive the message. Then the picture waits for the next frame and for compositing. The cold target of 50 ms and the warm target of 15–20 ms remain open.

Each edit checks whether every take still fits its clip. The check now runs only for clips the edit replaced and their linked sound, and for every clip after a frame rate change or new media facts. On a timeline of 1,000 linked picture and sound pairs with four takes each, a one-frame trim through `applyAll` took a median 50.7 ms before and 1.7 ms after (1.1 ms with no takes). `tests/version-fits-performance.timed.test.ts` keeps it within 10 ms of the same timeline without takes.

Memory comes back after the list closes. On the 1,000-cut project with GPU playback, headless on the machine's GPU, 25 open, hover and close cycles left five WebCodecs decoders live after every close and eight while open. Their JavaScript heaps after a forced collection stayed at 17.1–17.4 MiB in the editor and 8.1–8.3 MiB in the preview. Playwright's renderer PSS still rose about 6.6 MiB per cycle, because its network inspection keeps response bodies in Blink's buffer partition. Over a bare DevTools connection without network inspection, the editor renderer stayed at 307–325 MiB from the second cycle. The preview renderer's decoded image cache grew to 460 MiB by cycle 21, and Chromium then reclaimed it to about 320 MiB. Total PSS after closing went from 1,101 MiB at cycle 2 to a 1,209 MiB peak, then 996 MiB at cycle 22 and 1,070 MiB at cycle 30. Set `CUTROOM_VERSION_SCALE=1000 CUTROOM_VERSION_GPU=1 CUTROOM_VERSION_CYCLES=10` to repeat the decoder and memory record per cycle.

With no list open, `bench:timeline-ui` on main `f61dc9cd` and on this branch, three alternating rounds each, headless on the machine's GPU, gave the same frame times. Medians: key p95 20.5 ms on main and 19.9 ms here at 400 clips, 20.3 ms on both at 500 clips. Ripple p95 was 28.8 and 30.5 ms at 400 clips, and 31.4 and 29.9 ms at 500 clips. A single 200 ms ripple gap appeared once on each side.

Loading that document when a clip with versions is selected, before its list opens, was measured and rejected. In one native run on the 100-cut project with the clip selected first, the cold hover took 159.4 ms, against 386.5 and 347.0 ms in two runs without it. While the selected clip's takes were loaded, each of four Start edits on it reloaded the whole preview and took 583–786 ms. Without it they applied in place in 140–193 ms. A document carrying takes copies each take's timing, so it cannot take a timing edit in place.

25 consecutive headless runs on the GPU path with the machine's GPU all passed. Their cold hover median was 163.7 ms (69.8–226.3), forward 26.4 ms (10.6–113.6), reverse 35.1 ms (11.1–93.3) and click 31.1 ms (16.4–54.2). Earlier headed runs failed about once in seven with a hover that never showed. An idle headed page on the hidden workspace received 20 pointer events while the desktop's mouse moved, and the failed run's list saw its pointer leave at a position the test never used.

The numbered-frame test holds the alternate's original range request while its prepared proxy draws source frame 24 on a 30 fps timeline. Moving back to the saved row interrupts the wait for the original. Escape restores timeline frame 50, which shows numbered source frame 20. The test reads that number from the canvas before and after releasing the delayed request.

Native audition can also look up the hovered take's scrub proxy without waiting for discovery to reach that file. With an earlier lookup and the alternate's original read both held, the native regression test reads source frame 24 from the visible proxy and returns to source frame 20 on Escape. This still requires the native audition document to be ready.

The headed Chromium 155 retest of the same 100-cut sample measured 219.7 ms for cold Wide at a menu age of 63.3 ms. Nine forward hovers had a 37.1 ms median (25.3–128.7 ms) and nine reverse hovers had a 41.5 ms median (33.5–79.2 ms). The first opening still depends on original range reads when the scrub proxy is being made. These timings use Chromium's composited screencast samples. The 50 ms cold and 15–20 ms warm budgets remain open. Each of the three reopen cycles went from nine configured WebCodecs decoders to seven. Chromium PSS was 1,032 MiB before opening, 1,156 MiB with the list open and 1,190 MiB after the cycles.

The 100-cut headed comparison used `e95f5eba` as the baseline. The menu was open on the first clip while playing an alternate. PSS is in MiB. The closed figure was sampled 300 ms after the audition preview was replaced.

| Playback | PSS before / open / closed, baseline | PSS before / open / closed, bounded | List overhead, baseline → bounded | Hover median, baseline → bounded |
| -------- | -----------------------------------: | ----------------------------------: | --------------------------------: | -------------------------------: |
| Native   |                    834 / 1,012 / 895 |                     796 / 888 / 852 |                      178 → 92 MiB |                   35.7 → 43.9 ms |
| GPU      |                1,070 / 1,431 / 1,302 |               1,018 / 1,272 / 1,277 |                     361 → 254 MiB |                   29.7 → 39.8 ms |

Browser PSS includes Chromium's playback and compositor allocations. The GPU run still held 1,277 MiB at the closed sample. The bounded build releases its audition decoders on close, and this measurement does not establish when Chromium returns the remaining memory to the OS.

## Ramp audio runs

Measured on November 23, 2026, on the desktop while other work ran (load average 6 to 11 on 16 cores), main and this change alternating. The server's own path: `prepareRampPreview` on the bundled preview document of a 1,000-clip, 15-minute, 30 fps project, with the real media service, from a cold cache until every piece's sound is ready. The edit is then prepared the same way. "Pieces with sound" counts the ramp elements the next preview document actually plays from prepared audio. Jobs count cache entries written; on `main` its own evictions hide most of them, so its montage row gives the November 22 count, taken from the jobs it queued. Disk is `.cutroom/cache` afterwards.

| Project                                                         | Build           | Preparation  | Pieces with sound | Edit to sound  | Jobs for the edit | Disk   |
| --------------------------------------------------------------- | --------------- | ------------ | ----------------- | -------------- | ----------------- | ------ |
| 1,000 separate 0.9 s ramps; edit trims one by 5 frames          | `main`          | 408 s, 401 s | 256               | 326 s, 285 s   | 744 on Nov 22     | 42 MB  |
|                                                                 | this change     | 394 s, 430 s | 1,000             | 0.27 s, 0.34 s | 0                 | 183 MB |
| One 15-minute ramp cut into 1,000 pieces; edit splits piece 500 | `main` (Nov 22) | 350 s        | 256               | 261 s          | 745               | 42 MB  |
|                                                                 | this change     | 32 s, 26 s   | 1,000             | 0.32 s, 0.29 s | 0                 | 165 MB |

`main` stretched each piece on its own and kept ramp files under the cache's 256-entry limit, so a 1,000-piece document evicted three quarters of its own sound while preparing it, and the next document queued that work again. Runs have their own byte budget. A cut ramp is one run (15 minutes, 165 MB) built once. A separate short ramp is a run of about one second: a run starts on a 10 s block but reaches only as far as its pieces need, rounded up to a whole second. Preparing 1,000 of them costs about what `main` spent; each job is dominated by starting the media worker process (about 215 ms) and probing the file (about 55 ms), with the stretch itself under 100 ms. An earlier version of this change rounded every run up to a whole 10 s block: 628 s and 656 s, and 1,831 MB pinned past the 1 GiB budget. An edit costs nothing when it keeps its run.

A 30-minute run (330 MB) took 47 s to build, 38 times real time, and the process grew by 20 MB at most: the decoder writes to disk and the stretcher reads and writes fixed blocks.
