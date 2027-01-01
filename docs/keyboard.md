# Keyboard

Shortcuts do not fire while you type in a field or work in a dialog or menu, except the [panel keys](#panels), which leave a field. Esc leaves the agent composer or an inline field for the timeline and keeps the composer's draft. Esc also returns to the Select tool. Clicking a transport or editing button, a track's switches, or an inspector checkbox, switch or colour, gives the keyboard back to the timeline, so Space, J, K, L and the arrows keep driving playback.

Tab to a tool call in chat or a section heading in the Inspector. Enter or Space expands or collapses it. After a mouse click on the same heading, Space still plays the timeline.

Hover an icon button to see its name and shortcut. Press Ctrl+Alt+K or open **Keyboard shortcuts** in Settings to search by name or key. Up and Down skip actions you can't run, such as Ripple delete on Home. Press Enter or click an action to run it on the panel that had focus.

Some unlisted combinations show "Shortcut not yet supported". Tab, Shift+F10 and media keys keep their usual behavior.

| Action                                       | Keys                                                                                                           | Action id                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Export                                       | `Shift+8`                                                                                                      | `workspacePrimaryWorkspaceDeliver`                     |
| Projects                                     | `Shift+1`                                                                                                      | `fileProjectManager`                                   |
| New timeline                                 | `Ctrl+N`                                                                                                       | `fileNewTimeline`                                      |
| Select                                       | `A`                                                                                                            | `editPointer`                                          |
| Trim                                         | `T`                                                                                                            | `editTrim`                                             |
| Blade                                        | `B`                                                                                                            | `editBlade`                                            |
| Zoom and highlight                           | `H`                                                                                                            | `cutroomRegion`                                        |
| Draw                                         | `D`                                                                                                            | `cutroomDraw`                                          |
| Comment                                      | `C`                                                                                                            | `cutroomComment`                                       |
| Play or stop                                 | `Space`                                                                                                        | `controlPlayToggle`                                    |
| Record or stop voiceover                     | `Ctrl+Alt+Shift+V`                                                                                             | `cutroomRecordVoiceover`                               |
| Play forward, faster on repeat               | `L`, `4`                                                                                                       | `controlPlayForward`                                   |
| Play reverse, faster on repeat               | `J`, `3`                                                                                                       | `controlPlayReverse`                                   |
| Play forward at 4x                           | `Shift+L`                                                                                                      | `controlFastForward`                                   |
| Play reverse at 4x                           | `Shift+J`                                                                                                      | `controlFastReverse`                                   |
| Stop                                         | `K`                                                                                                            | `controlStop`                                          |
| Play around the selection or playhead        | `/`                                                                                                            | `controlPlayAroundToPlayAroundCurrentSelection`        |
| Play around the clip under the playhead      | `Shift+/`                                                                                                      | `controlPlayAroundToPlayAroundCurrentClip`             |
| Previous frame                               | `Left`                                                                                                         | `controlStepReverse`                                   |
| Next frame                                   | `Right`                                                                                                        | `controlStepForward`                                   |
| Back one second                              | `Shift+Left`                                                                                                   | `controlLargeStepReverse`                              |
| Forward one second                           | `Shift+Right`                                                                                                  | `controlLargeStepForward`                              |
| Previous edit                                | `Up`                                                                                                           | `controlClipPrev`                                      |
| Next edit                                    | `Down`                                                                                                         | `controlClipNext`                                      |
| Previous keyframe                            | `[`                                                                                                            | `controlKeyframePrev`                                  |
| Next keyframe                                | `]`                                                                                                            | `controlKeyframeNext`                                  |
| Previous marker                              | `Shift+Up`                                                                                                     | `controlMarkersPrev`                                   |
| Next marker                                  | `Shift+Down`                                                                                                   | `controlMarkersNext`                                   |
| Previous gap                                 | `Ctrl+Alt+;`                                                                                                   | `controlGapPrev`                                       |
| Next gap                                     | `Ctrl+Alt+'`                                                                                                   | `controlGapNext`                                       |
| Previous agent change                        | `Alt+;`                                                                                                        | `cutroomPreviousAgentChange`                           |
| Next agent change                            | `Alt+'`                                                                                                        | `cutroomNextAgentChange`                               |
| Timeline start                               | `Home`                                                                                                         | `controlTimelineStart`                                 |
| Timeline end                                 | `End`                                                                                                          | `controlTimelineEnd`                                   |
| First frame                                  | `;`                                                                                                            | `controlFirstFrame`                                    |
| Last frame                                   | `'`                                                                                                            | `controlLastFrame`                                     |
| Go to a time                                 | `=`                                                                                                            | `controlGotoTimecode`                                  |
| Mark in                                      | `I`                                                                                                            | `markIn`                                               |
| Mark out                                     | `O`                                                                                                            | `markOut`                                              |
| Clear in                                     | `Alt+I`                                                                                                        | `markResetIn`                                          |
| Clear out                                    | `Alt+O`                                                                                                        | `markResetOut`                                         |
| Clear in and out                             | `Alt+X`                                                                                                        | `markResetInOut`                                       |
| Go to in                                     | `Shift+I`                                                                                                      | `controlGotoIn`                                        |
| Go to out                                    | `Shift+O`                                                                                                      | `controlGotoOut`                                       |
| Loop                                         | `Ctrl+/`                                                                                                       | `controlLoop`                                          |
| Mute                                         | `Ctrl+Shift+M`                                                                                                 | `cutroomToggleMute`                                    |
| Copy clips                                   | `Ctrl+C`                                                                                                       | `editCopy`                                             |
| Cut clips, leaving a gap                     | `Ctrl+X`                                                                                                       | `editCut`                                              |
| Cut clips and close the gap                  | `Ctrl+Shift+X`                                                                                                 | `editRippleCut`                                        |
| Paste clips                                  | `Ctrl+V`                                                                                                       | `editPaste`                                            |
| Paste attributes                             | `Alt+V`                                                                                                        | `editPasteAttributes`                                  |
| Paste insert                                 | `Ctrl+Shift+V`                                                                                                 | `editPasteInsert`                                      |
| Insert source at playhead                    | `F9`                                                                                                           | `editInsertOverwriteActionInsert`                      |
| Overwrite with source at playhead            | `F10`                                                                                                          | `editInsertOverwriteActionOverwrite`                   |
| Replace from source                          | `F11`                                                                                                          | `editInsertOverwriteActionReplace`                     |
| Place source on top                          | `F12`                                                                                                          | `editInsertOverwriteActionPlaceOnTop`                  |
| Video destination, V1 to V8                  | `Alt+1`, `Alt+2`, `Alt+3`, `Alt+4`, `Alt+5`, `Alt+6`, `Alt+7`, `Alt+8`                                         | `editTrackDestinationSelectionTargetV`                 |
| Audio destination, A1 to A8                  | `Ctrl+Alt+1`, `Ctrl+Alt+2`, `Ctrl+Alt+3`, `Ctrl+Alt+4`, `Ctrl+Alt+5`, `Ctrl+Alt+6`, `Ctrl+Alt+7`, `Ctrl+Alt+8` | `editTrackDestinationSelectionTargetA`                 |
| Toggle video destination                     | `Alt+9`                                                                                                        | `editTrackDestinationSelectionTargetVideoAll`          |
| Toggle audio destination                     | `Ctrl+Alt+9`                                                                                                   | `editTrackDestinationSelectionTargetAudioAll`          |
| Toggle video and audio destinations          | `Alt+0`                                                                                                        | `timelineTrackDestinationSelectionTargetAudioVideoAll` |
| Video destination up                         | `Ctrl+Shift+Up`                                                                                                | `editVideoMoveTrackDestinationUp`                      |
| Video destination down                       | `Ctrl+Shift+Down`                                                                                              | `editVideoMoveTrackDestinationDown`                    |
| Audio destination up                         | `Ctrl+Alt+Up`                                                                                                  | `editAudioMoveTrackDestinationUp`                      |
| Audio destination down                       | `Ctrl+Alt+Down`                                                                                                | `editAudioMoveTrackDestinationDown`                    |
| Move clips up a track                        | `Alt+Up`                                                                                                       | `editMoveClipsUp`                                      |
| Move clips down a track                      | `Alt+Down`                                                                                                     | `editMoveClipsDown`                                    |
| Undo                                         | `Ctrl+Z`, `` ` ``                                                                                              | `editUndo`                                             |
| Redo                                         | `Ctrl+Shift+Z`                                                                                                 | `editRedo`                                             |
| Focus the left panel's tabs                  | `Ctrl+1`                                                                                                       | `cutroomFocusLeftPanel`                                |
| Focus Media                                  | `Ctrl+2`                                                                                                       | `viewActiveWindowSelectionMediaPoolClips`              |
| Focus the Library                            | `Ctrl+6`                                                                                                       | `viewActiveWindowSelectionEffects`                     |
| Focus the viewer on the source               | `Ctrl+3`                                                                                                       | `viewActiveWindowSelectionSourceViewer`                |
| Focus the timeline                           | `Ctrl+4`                                                                                                       | `viewActiveWindowSelectionTimeline`                    |
| Focus the viewer on the timeline             | `Ctrl+5`                                                                                                       | `viewActiveWindowSelectionTimelineViewer`              |
| Focus the inspector                          | `Ctrl+9`                                                                                                       | `viewActiveWindowSelectionInspector`                   |
| Show or hide the mixer                       | `Shift+7`                                                                                                      | `workspacePrimaryWorkspaceAudio`                       |
| Show or hide code                            | `Ctrl+Alt+C`                                                                                                   | `cutroomToggleCode`                                    |
| Open the selected composition or captions    | `Enter`                                                                                                        | `cutroomOpenComposition`                               |
| Show the source or the timeline              | `Alt+Q`                                                                                                        | `viewToggleSourceTimeline`                             |
| Fullscreen viewer                            | `P`, `Ctrl+F`                                                                                                  | `workspaceViewerModeCinemaViewer`                      |
| Fit the timeline, or return to the last zoom | `Shift+Z`                                                                                                      | `viewZoomSubZoomToFit`                                 |
| Zoom to selection                            | `Alt+Z`                                                                                                        | `cutroomZoomToSelection`                               |
| Zoom the timeline in                         | `Ctrl+=`, `Ctrl+Shift+=`                                                                                       | `viewZoomSubZoomIn`                                    |
| Zoom the timeline out                        | `Ctrl+-`                                                                                                       | `viewZoomSubZoomOut`                                   |
| Select all clips                             | `Ctrl+A`                                                                                                       | `editSelectAll`                                        |
| Select nearest edit point                    | `V`                                                                                                            | `editSelectEditPoint`                                  |
| Cycle edit point type                        | `U`                                                                                                            | `editToggleEditPointType`                              |
| Select clips at the playhead                 | `Shift+V`                                                                                                      | `editSelectItemAtPlayhead`                             |
| Select clips forward on auto-select tracks   | `Y`                                                                                                            | `editSelectClipsSelectTrackAfter`                      |
| Select clips forward on all tracks           | `Alt+Y`                                                                                                        | `editSelectClipsSelectAllAfter`                        |
| Select clips backward on auto-select tracks  | `Ctrl+Y`                                                                                                       | `editSelectClipsSelectTrackBefore`                     |
| Select clips backward on all tracks          | `Ctrl+Alt+Y`                                                                                                   | `editSelectClipsSelectAllBefore`                       |
| Deselect all; Esc again leaves a composition | `Shift+A`, `Esc`                                                                                               | `editDeselectAll`                                      |
| Ripple trim the start to the playhead        | `Q`                                                                                                            | `trimRippleStartToPlayhead`                            |
| Ripple trim the end to the playhead          | `W`                                                                                                            | `trimRippleEndToPlayhead`                              |
| Trim start to the playhead                   | `Shift+[`                                                                                                      | `editNudgeTrimStepTrimStart`                           |
| Trim end to the playhead                     | `Shift+]`                                                                                                      | `editNudgeTrimStepTrimEnd`                             |
| Swap with previous clip                      | `Ctrl+Shift+,`                                                                                                 | `editNudgeSwapEditReverse`                             |
| Swap with next clip                          | `Ctrl+Shift+.`                                                                                                 | `editNudgeSwapEditForward`                             |
| Freeze frame                                 | `Shift+R`                                                                                                      | `clipFreezeFrame`                                      |
| Razor at the playhead                        | `E`                                                                                                            | `editBladeRazor`                                       |
| Split at the playhead                        | `Ctrl+\`                                                                                                       | `editM2SplitClip`                                      |
| Join clips at a through edit                 | `Alt+\`                                                                                                        | `editM2JoinClip`                                       |
| Lift, leaving a gap                          | `X`, `Backspace`                                                                                               | `editBackspace`                                        |
| Ripple delete                                | `Shift+X`, `Delete`                                                                                            | `editDelete`                                           |
| Turn clips on or off                         | `Alt+D`                                                                                                        | `editClipEnabled`                                      |
| Show the clip's next version                 | `Ctrl+Alt+]`                                                                                                   | `cutroomNextVersion`                                   |
| Show the clip's previous version             | `Ctrl+Alt+[`                                                                                                   | `cutroomPreviousVersion`                               |
| Camera scene                                 | `1`                                                                                                            | `cutroomSceneCamera`                                   |
| Screen scene                                 | `2`                                                                                                            | `cutroomSceneScreen`                                   |
| Side by side scene                           | `5`                                                                                                            | `cutroomSceneSide`                                     |
| Inset scene                                  | `6`                                                                                                            | `cutroomSceneInset`                                    |
| Camera half scene                            | `7`                                                                                                            | `cutroomSceneHalf`                                     |
| No scene                                     |                                                                                                                | `cutroomSceneNone`                                     |
| Nudge or trim one frame left                 | `,`                                                                                                            | `editNudgeTrimStepNudgeReverse`                        |
| Nudge or trim one frame right                | `.`                                                                                                            | `editNudgeTrimStepNudgeForward`                        |
| Nudge or trim five frames left               | `Shift+,`                                                                                                      | `editNudgeTrimStepTrimMultiFrameLeft`                  |
| Nudge or trim five frames right              | `Shift+.`                                                                                                      | `editNudgeTrimStepTrimMultiFrameRight`                 |
| Switch Trim keys between slip and slide      | `S`                                                                                                            | `trimToggleSlideMode`                                  |
| Slip sound one frame left                    | `Alt+,`                                                                                                        | `editSlipAudioOneFrameReverse`                         |
| Slip sound one frame right                   | `Alt+.`                                                                                                        | `editSlipAudioOneFrameForward`                         |
| Linked selection                             | `Ctrl+Shift+L`                                                                                                 | `editLinkedSelection`                                  |
| Link clips                                   | `Ctrl+Alt+L`                                                                                                   | `editLink`                                             |
| Change clip duration                         | `Ctrl+D`                                                                                                       | `clipChangeClipDuration`                               |
| Show keyframes                               | `Shift+C`                                                                                                      | `cutroomKeyframes`                                     |
| Show speed curve                             | `Ctrl+R`                                                                                                       | `clipRetimeControls`                                   |
| Reset speed                                  | `Ctrl+Alt+R`                                                                                                   | `clipResetRetime`                                      |
| Change clip speed                            | `R`                                                                                                            | `clipChangeClipSpeed`                                  |
| Match frame in the source viewer             | `F`                                                                                                            | `editMatchFrame`                                       |
| Add transitions                              | `Ctrl+T`                                                                                                       | `editAddTransition`                                    |
| Add video transition                         | `Alt+T`                                                                                                        | `editAddVideoTransition`                               |
| Add audio transition                         | `Shift+T`                                                                                                      | `editAddAudioTransition`                               |
| Add title                                    | `Alt+Shift+T`                                                                                                  | `cutroomAddTitle`                                      |
| Add a marker                                 | `M`                                                                                                            | `markMarkerAdd`                                        |
| Add keyframe                                 | `Ctrl+[`                                                                                                       | `markKeyframeMakeDynamic`                              |
| Add held keyframe                            | `Ctrl+]`                                                                                                       | `markKeyframeMakeStatic`                               |
| Delete keyframe                              | `Alt+]`                                                                                                        | `markKeyframeDelete`                                   |
| Record move                                  | `Alt+R`                                                                                                        | `cutroomRecordMove`                                    |
| Snapping                                     | `Alt+C`                                                                                                        | `editSnapping`                                         |
| Audio scrubbing                              | `Shift+S`                                                                                                      | `editScrubAudio`                                       |
| Safe zones                                   | `Alt+Shift+S`                                                                                                  | `viewSafeAreaToggle`                                   |
| Grid                                         | `Shift+G`                                                                                                      | `cutroomToggleGrid`                                    |
| Bypass grades                                | `Shift+D`                                                                                                      | `viewBypassColorGrades`                                |
| Scopes                                       | `G`                                                                                                            | `cutroomScopes`                                        |
| Save frame as PNG                            | `Ctrl+Alt+G`                                                                                                   | `viewStillsStillGrab`                                  |
| Keyboard shortcuts                           | `Ctrl+Alt+K`                                                                                                   | `resolveCustomizedActions`                             |

## Playback

L and J double the speed on each press, up to 8x. The other direction drops back to 1x, and Shift starts at 4x. Hold L or J and let go to return to the speed and direction from before the press; to keep the new speed instead, turn off **Hold L or J for a momentary speed** in **Settings > Playback**. Hold K and tap L or J to step one frame, or hold K with L or J to play at half speed. K alone stops. Every speed plays sound, and reverse plays it backwards, whether or not audio scrubbing is on.

Tab to the playhead below the picture. Left or Down steps back one frame. Right or Up steps forward one frame. Page Up moves forward one second, Page Down moves back one second, and Home and End go to the first and last frames. These keys also work in Source and fullscreen. After a mouse drag, Up and Down jump between edits again.

Shift+S turns audio scrubbing on or off. It is off by default, so dragging the playhead and stepping frames are silent. While it is on, dragging the playhead plays the sound under it and the arrow keys play the frame they land on.

Space on the last frame plays from the start, or from In with Loop on. Pressed while a project is still opening, it plays the project once it has opened, and pressing it again before then takes that back.

Loop repeats the part between In and Out that’s still on the timeline. If a cut removes the whole marked range, Loop repeats the remaining timeline until you change the marks or undo the cut.

`=` opens the clock for a time: type its digits, which fill from the right, then Enter to go there or Esc to stay.

`/` plays from two seconds before the selected clips, gap or cut to two seconds after them, or two seconds either side of the playhead when nothing is selected, then puts the playhead back. Press `/` again to restart the pass. With Loop on it repeats. Any other playback key or seek ends it.

Shift+`/` does the same around the clip Q and W would act on, with its linked partners, whatever is selected. With no clip under the playhead it says so. In the source viewer it plays the whole source.

Ctrl+Alt+; and Ctrl+Alt+' go to the previous and next gap on unlocked auto-select tracks. Home and End bring the playhead back into view even if it was already on the first or last frame. The zoom keys keep the playhead still when it is on screen. Shift+Z fits the whole timeline, and pressing it again returns to the last zoom. Alt+Z fills the timeline with the selected clips or gap, or zooms in on the selected cut.

Ctrl+Alt+Shift+V starts recording a voiceover at the playhead, even with no track armed. Speak once it says Recording: until playback moves it says Starting, and stopping then saves nothing. While it records, that key, Space and K stop and save the take. While it records, playback keeps time with the microphone, so on a busy computer the picture skips ahead instead of waiting for a clip to load. If playback stands still for four seconds, the take stops and is saved. The take keeps everything you said. A take that runs past the end of the timeline keeps the rest in its file, and a notice says how much. Esc stops and asks before discarding it, even from a field.

## Source viewer

Double-click a file in Media, press Enter on it, or choose Open in source viewer from its menu to load it in the viewer. While the viewer shows a source, the playback, playhead and mark keys drive it: I and O mark the part you want, and Up and Down move between its marks and ends. Alt+Q, or Timeline and Source beside the clock, switches the viewer between the source and the timeline. Each file keeps its own marks across reloads, outside undo, and reopens at its In mark. A still runs five seconds.

F9 inserts the marked part at the timeline's playhead and F10 overwrites with it, whichever the viewer shows. With no marks they place the whole file. The viewer then shows the timeline and the playhead moves to the end of the new clip, so the next F9 or F10 follows on. F11 replaces the clip under the playhead on the destination track, lining up the source and timeline playheads and keeping the clip's length, so the source needs enough media on both sides. F12 places the marked part on a free track above the video destination, adding a track if needed. A source with only sound goes on a free audio track below the audio destination.

Alt+1 to Alt+8 choose V1 to V8 as the video destination, and Ctrl+Alt+1 to Ctrl+Alt+8 choose A1 to A8 as the audio destination. Pressing a lit destination's key again, or clicking it, turns that kind off, and a key for a missing track says so. Alt+9 and Ctrl+Alt+9 toggle the video and audio destinations, and Alt+0 turns both off if either is on, or both on. The up and down keys move to the next track header above or below. To add a track, use a track header's menu. [What the destinations do](editing.md).

Timeline editing keys such as Q, W, E, X, Shift+X, M and the paste keys act on the timeline while the source is shown and switch the viewer to it. F opens the media under the playhead in the source viewer at the same frame: the selected clip, or else the top picture, then the first sound on auto-select tracks.

## Selecting

Ctrl+A selects every clip on unlocked tracks, including tracks with auto-select off and clips that are off. Shift+A and Esc clear the selection. Inside a sub-composition, Esc with nothing selected returns to the composition above, and Enter opens the selected composition clip. On generated captions, Enter opens Script on their footage instead, as double-click does ([Captions](editing.md#captions)).

Shift+V selects the clip Q and W would act on, with its linked partners, and every other clip under the playhead that fits within it, such as a title over the shot. A clip that runs past it, such as a music bed, stays out.

Y and Ctrl+Y select forward and backward on unlocked auto-select tracks. Alt+Y and Ctrl+Alt+Y use every unlocked track. Forward takes clips that start at or after the playhead, and backward clips that start at or before it. They replace the selection and do not move the playhead.

V selects the nearest edit point on the video destination, or the audio destination if the video one has none. At a cut it selects both sides for a roll, and U cycles through the outgoing end, the incoming start and the roll. Brackets mark the selected edges.

Ctrl+Shift+L turns linked selection on or off. With it off, clicks, marquees, nudges and edit-point trims act on picture and sound separately.

While text is selected in chat, notes, code or a field, Ctrl+A, Ctrl+C and Ctrl+X act on the text. A click in the timeline or picture gives them back to clips.

## Editing

Each key press is one undo step and acts on the clips that were on screen when you pressed it. If an agent changed those clips first, nothing happens and the notice says "An agent changed those clips first. Press it again." When an edit is refused, the notice says why.

Q, W, E and Ctrl+\ use the selected clips under the playhead, even with Auto-select off. If none is selected there, they use unlocked tracks with Auto-select on. At a cut the playhead is on the incoming clip. E and Ctrl+\ razor only where the playhead is inside a clip.

Q and W ripple trim one clip, including its partners when Linked selection is on. With no selection under the playhead, they prefer picture over sound. Q leaves the playhead on the clip's new start and W at the cut.

Other unlocked tracks follow the trim when **Sync lock** is on. To trim a shot without shortening a separate music bed, select the shot and turn off Sync lock on the music track. Turning off Auto-select alone won't protect the bed. The trim is refused if it would put protected linked clips out of sync or remove a whole clip on another track. A red bracket marks a clip that would be removed.

Shift+[ and Shift+] trim the start or end of the selected clips under the playhead to the playhead, so B-roll or a title can end early without cutting the shot and voice below it. If none is selected there, they trim every clip under the playhead on unlocked auto-select tracks. With Select they leave gaps. With Trim they close the time as Q and W do.

X and Backspace lift the selection and leave a gap. Shift+X and Delete ripple delete it, closing the time on every track that follows.

Something that only lies over the talk, such as a whoosh, a title or B-roll, is removed alone instead: the talk and everything else stay where they are, and a notice says the time wasn't closed up. To close it too, mark In and Out around it and press Shift+X. Deleting the talk itself, alone or with other clips, always closes the time. Cutroom takes these for the talk:

- Clips on a track whose Role is Dialogue or Voiceover, voiceovers recorded in Cutroom, and files with a script.
- Video heard with its own sound, unless other talk plays under most of it, as under B-roll.

A narration or microphone file that has none of these, and isn't linked to its video, counts as music. Set its track's Role to Dialogue or Voiceover to protect it. When Delete finds no talk and closes the time over sound on a track without a Role, a notice names that track, such as "Also cut Mic.", once while the project is open. Talk on a track that is locked or has Sync lock off isn't cut by a ripple, so it doesn't hold the time open.

A ripple delete that would take an unselected whole clip off another track is refused, the clips in the way get a red bracket, and the viewer says what it would remove and, when one long selected clip such as a music bed causes it, which clip to deselect. With a gap selected, all four keys close it.

If another edit clears the selection, press Esc to let Delete or Backspace act on the marked range.

With nothing selected and both In and Out marked, X lifts the range from unlocked tracks with Auto-select on. Shift+X also closes the range on those tracks and on other unlocked tracks with Sync lock on. To leave a track out of a marked ripple delete, turn off both switches there. Cutroom refuses a lift that leaves a linked partner behind, or a ripple that breaks linked sync or removes a whole clip on a track that only follows through Sync lock.

Press I, O, Shift+X to cut out a pause. The marks clear, the playhead parks on In, and one undo puts it all back. The notice says when the range removed a whole clip from another track. With only one mark set, it says which one is missing.

Ctrl+Shift+X copies the selected clips and ripple deletes them, leaving the time open over the talk as Delete does, so Ctrl+V or Ctrl+Shift+V puts them back elsewhere.

Alt+\ joins a selected through edit or all matching cuts between selected pieces. Without a selection, it joins matching cuts at the playhead on unlocked auto-select tracks. It puts back what E cut, with linked partners, keyframes and volume points. It refuses, with the reason, when the pieces do not continue the same source, when either was changed after the cut, when either has a speed ramp, or when a fade or transition sits at the cut.

Ctrl+Shift+, and Ctrl+Shift+. swap one selected clip with the clip next to it on the left or right, with linked partners. Remove transitions touching the clips first. Alt+Up and Alt+Down move the selected clips to the next track of their kind. A move that would cover another clip is refused.

`,` and `.` nudge the selected clips and their linked partners one frame, and Shift+`,` and Shift+`.` five, overwriting what they land on. With the Trim tool they slip the selected clips instead, so `.` shows one frame earlier of the source. S switches them between slip and slide, which moves the clips between their neighbours. Alt+`,` and Alt+`.` slip only the selected sound, which puts it out of sync with its picture. If even one clip would run past the start or end of its source, the whole selection stays put. Holding any of these keys repeats, and the whole hold is one undo step.

With an edit point selected, `,` and `.` trim it one frame, or five with Shift. With Trim a one-sided trim ripples. At frame zero, press `,` or drag the first edge left with Trim to bring back earlier footage. With Select it leaves a gap when shortened and stops at the neighbour when extended.

Ctrl+Alt+L unlinks the selected clips when any is linked and links them otherwise. Ctrl+D brings the selected clip's Duration into view in the inspector and selects its value. R does the same for Speed on video and audio clips. Press Enter to apply a new value or Esc to cancel. Ctrl+Alt+[ and Ctrl+Alt+] show the clip's previous and next version.

Shift+R holds the whole video clip under the playhead on the current frame, keeping its position, length, fades and keyframes. Freeze frame in the clip menu inserts a two-second freeze instead. Alt+D switches each selected clip from on to off or off to on. Disabled clips stay on the timeline, dimmed, and preview and export leave them out. One Undo restores the whole selection.

1, 2, 5, 6 and 7 set the Camera, Screen, Side by side, Inset and Camera half scenes of a synced take (5 puts the screen above the camera in a portrait project), while 3 and 4 still play reverse and forward. With synced pieces selected they set each run of them; otherwise they set the scene from the playhead to the next scene change. They work during playback without stopping it. [How scenes work](editing.md).

Alt+Shift+T adds a five-second lower-left title at the playhead on the first unlocked video track above the video destination that is free for those five seconds and above every clip showing in them, or on a new top track when none is. It goes under captions showing there, and can go under a clip with its background removed or an adjustment layer. The timeline scrolls to show the whole title at the same zoom, and the inspector opens on its Text field, so type the words and press Enter. One undo removes the title and any track it added.

## Copy and paste

Ctrl+C copies the selected clips with their linked partners, and Ctrl+X copies and lifts them. Ctrl+V pastes at the playhead, overwriting only the copied spans, with picture and standalone sound on their original tracks. With the playhead at the end of the timeline, the paste goes after the last clip and the playhead moves to the new end. Ctrl+Shift+V inserts instead, opening the whole copied span, gaps included, and rippling the destination tracks and unlocked tracks with sync lock on. Both select the pasted clips. The clipboard belongs to the project and lasts while the server runs. In a timeline at another frame rate, clips keep their times and source as they do when a timeline's [format](editing.md#project-format) changes. A copied clip too short for one frame there refuses the paste.

You can paste while Copy is still running. At End, each queued paste follows the latest clip. Elsewhere, if another editor changes a destination clip before the paste can land, Cutroom asks you to try again. Your copy stays ready. If you seek or select another clip while waiting, the paste leaves that choice in place.

Alt+V pastes the copied clip's transform, keyframes, grade, region, gain, audio effects and constant speed onto the selected clips. A different speed resizes the clips and ripples what follows on unlocked tracks with sync lock on. If either clip has a speed ramp, or the destination is linked to a composition, the speed is skipped and a notice says so.

## Transitions and fades

Ctrl+T adds a one-second cross dissolve centred on the cut nearest the playhead, between two clips, scenes or nested timelines on unlocked auto-select tracks, preferring picture, and the linked sound crossfades with it. Where only one side of the cut has media to play, the dissolve sits on that side. With one clip and its linked partners selected it takes the nearest cut touching it. Where the clip's nearest edge to the playhead meets no other clip, the picture [fades](editing.md#picture-fades) in or out there for a second instead, and its linked sound for 3 frames. When several pictures cut on the same frame, such as a synced camera and screen, the one on show gets it. Alt+T works on picture alone, and Shift+T on sound alone with a 2-frame crossfade. Where the media runs short, the transition is shortened to fit and a notice says so. On a cut that already has a transition, it keeps its kind and gets the default length again.

A clip and its linked partners count as one selection. With two or more selected, these keys add a transition at every cut between selected clips on the same unlocked track, in one undo step. Shift+T also does this with two or more sound clips selected, even when they all belong to one linked group, such as the camera and screen sounds of a synced take. A cut that already has a transition, or a fade on either clip's edge there, keeps it and gets no new transition on that track, including a video with its own fade. A separate linked picture track can still get its dissolve. Ctrl+T and Shift+T also fade each selected sound clip in or out over 3 frames where its start or end touches nothing. Sound gets no crossfade where a clip runs straight on into more of the same file. The notice counts kept, shortened and skipped cuts.

## View and review

Alt+Shift+S shows the viewer's safe zones and Shift+G its thirds grid. Shift+D shows every graded clip ungraded in the viewer until you press it again, and the Colour section reads Bypassed meanwhile. Exports keep the grade. G shows an RGB parade and vectorscope in the inspector, opening it if needed. Use the scopes to compare a source before and after **Colour → Source → Match**. Scopes need GPU playback.

While typing a note, Enter adds it and Shift+Enter starts a new line. Esc discards the draft. Ctrl+Z undoes typing first, then strokes, and Ctrl+Shift+Z brings them back.

Ctrl+Z and Ctrl+Shift+Z step through your own edits, including Rename and Remove in Media, and skip imports and changes made outside Cutroom. In a text field they undo typing. When later work blocks an undo, the notice names the blocking edit and offers **Undo both** when that is safe, or **Skip** to leave your edit and move to the next older one.

Shift+8 opens [Export](editing.md#export), set to the In to Out range when both are marked. Choose Chapters file or Captions file to save them beside the video. For sound alone, choose WAV and check Stems if you also want separate dialogue, music and effects files. Enter starts the export once it is ready. Closing the dialog keeps the job running, and the Export indicator opens it again.

On home, the arrow keys, Home and End move between projects, Enter opens one, and F2 renames it in place. In the editor, Shift+1 goes to Home. Ctrl+N adds an empty timeline and opens it. A browser tab keeps Ctrl+N for a new window, so there use the + button in Compositions. The desktop app passes the key to Cutroom.

## Panels

The panel keys move the keyboard between panels from anywhere in the editor, even from a text field, which keeps its value or draft. Dialogs, menus and popovers keep the keyboard until they close. Ctrl+7 shows the unsupported shortcut notice.

- Ctrl+1 shows the left panel and focuses its current tab. Left and Right, Home and End switch between Agent, Review, Script and Media, and focus stays on the tab, so Tab goes on into the panel it shows. A draft in the composer stays where you left it.
- Ctrl+2 returns to the last focused file in Media, or the first file. Up, Down, Home and End move between files. Enter opens the file in the source viewer. If Compositions is open, Ctrl+2 focuses that list instead. Use Up and Down to choose a composition and Enter to open it.
- Ctrl+3 and Ctrl+5 focus the viewer, showing the loaded source or the timeline. With no file loaded, Ctrl+3 says so.
- Ctrl+4 focuses the timeline and shows it in the viewer.
- Ctrl+6 focuses the Library.
- Ctrl+9 opens and focuses the inspector.

A line along the top edge marks the panel with the keyboard.

## Menus

Right-click a clip, a transition, an empty lane, a track header, the ruler, a marker, a file in Media, the picture or a project on home to open its menu. The menu key and Shift+F10 open it from the keyboard for the selected clips or gap or the focused header, marker, file or project. Up and Down move between rows, Home and End jump, letters search, Enter or Space chooses, and Esc closes the menu. A click outside closes it without acting on what is under it. A row with a shortcut shows its key and does the same as the key. Unavailable rows stay in the menu, dimmed, and are skipped. The clip menu keeps everyday edits, Reveal media and Inspector at the top level and gathers the rest under Speed, Scene, Audio and Look. Point at one of these, or press Right, Enter or Space on it, to open its rows beside it; Left or Esc goes back to the group.

A right-click on an unlocked clip selects it with its linked partners unless it is already selected, so the menu acts on the whole selection. Right-clicking a locked clip opens its track menu. Choose **Lock** to unlock the track without changing the selection. A right-click on the empty time between two clips, or before a track's first clip, selects that gap and puts **Close gap** and **Close all gaps** at the top of the menu. [What counts as a gap](editing.md). A right-click on the rest of an empty lane clears the selection. On empty time the menu offers only what needs no clip. A right-click on a transition selects it, to change its kind or remove it. On the ruler it moves the playhead there, to add a marker or mark in and out, and on a marker it offers Edit marker and Remove marker. On the picture, with Select, a right-click picks the clip under the pointer. With synced camera or screen pieces selected, the clip menu's Scene group lists the scenes and No scene, with the selected pieces' scene checked.

With dialogue clips selected, press Shift+F10 and choose **Even out levels** to reduce loudness differences in one undo step.

A track header's menu holds Lock, Sync lock, Auto-select, and Enable on video or Mute, Solo and Arm on audio. An audio header adds Set gain..., Effects..., Reset gain and Role, which shows the track's role and opens the rest. Every header's menu has Height of all tracks (Compact, Normal, Tall), Add title, Add adjustment layer, Add video track, Add audio track and Remove empty track.

A Media file's menu opens it in the source viewer, and Insert at playhead and Overwrite at playhead place the whole file on the destination tracks. Place on top, or Place on a free track for a sound file, puts it on another track, selects it and leaves the playhead where it is. Rename puts the name in a field, Enter or clicking away renames, and Esc keeps the old name. Remove moves the file to the project's `trash` folder and asks first when clips still use it. [What each does to the project](editing.md#media-files). With a file focused from the keyboard, Backspace, X, Delete and Shift+X remove it. After a click on a file, those keys still edit the timeline.

## Mouse

A, T and B switch to Select, Trim and Blade, and D and C to Draw and Comment.

- **Select (A).** Drag a clip's body to move it, along its track or to another. Drag an edge to resize it, and its linked partners' same edge moves with it. On clips narrower than 3 px, the whole clip is a handle for moving. Zoom in to resize or use Trim to adjust the cut. With Alt held or linked selection off, only partners of the same kind, sound or picture, move.
- **Trim (T).** Drag an edge to ripple trim it, or a cut between two clips to roll it, even under a transition, which moves with the cut. Hold Alt at the press, or turn linked selection off, to roll only the sound or only the picture for a J or L cut. Other cuts move with it only where the two linked takes meet on that frame. A song that starts where a second microphone ends stays put. The readout shows how far the sound cut sits from the picture cut, such as Sound 12 f early. Drag a clip's body to slip it, showing another part of its source. Drag its name strip to slide it between its neighbours. The viewer shows the new In and Out while you drag.
- **Blade (B).** Click a clip to razor it at that frame.

Each drag is one undo step and Esc cancels it. Linked clips move together; hold Alt at the press to move one alone. A move onto another clip overwrites the frames it covers. Locked tracks refuse a move, and picture cannot go on an audio track. Beside the held edge a readout shows how far it moved, the clip's new length and what it snapped to. When the edge stops short, the readout turns red and says why, such as End of media.

Drag a clip straight up or down to change tracks without shifting its timing. When snapping is on, Cutroom ignores less than three pixels of sideways movement during a track change.

With snapping on, a dragged edge jumps to a nearby clip edge, the playhead, a marker, In or Out, or a [beat](editing.md#beats) when none of those is near, and a line marks where. Alt+C turns snapping off or on, even mid-drag, and holding Ctrl turns it off until you let go.

Linked picture and sound that have drifted apart, after an Alt-drag, an Alt+`,` or a slip of one part alone, show a red badge by the name with how many frames each plays its source late (+) or early (-) against the other. In a take synced by sound, each file's picture and sound measure against the camera, so a screen recording moved or slipped alone shows its offset too. Ctrl+Alt+L unlinks the selected clips, and links them again. Unlinked clips have no badge.

Click a clip to select it and click it again to clear the selection. Linked clips count as one, so you can click any member to clear the group. If other clips are also selected, the first click narrows the selection to that clip and its linked partners.

Ctrl-click adds or removes a clip, Shift-click selects through to it, Alt-click leaves linked clips out, and dragging from an empty lane draws a marquee. It follows the pointer while the timeline scrolls. Press Esc before releasing to return to the previous selection. Click the empty time between two clips, or before a track's first clip, to select that gap.

In [Script](editing.md#script), click a word or drag across a passage to select it. Ctrl-click (Cmd-click on Mac) extends the selection through a word. Shift+Left and Shift+Right extend it one word at a time. Right-click a word or a selection for Cut, Hide, Restore and Listen when available. Shift-click or Shift-drag to cut words. Start on a struck word to restore instead. Esc cancels the edit. Select a pause length and press Delete or Backspace to shorten just that gap to the duration set by **Leave**. While words are selected, X cuts, R restores, H hides, `/` listens, T tightens pauses and Esc clears the selection. After you click Listen or Stop, those keys still act on the selected words. Ctrl+F finds words while Script has focus.

Middle-drag the ruler to pan through time. Middle-drag over the tracks to pan in both directions. Ctrl+wheel, Alt+wheel and a trackpad pinch zoom around the playhead, or around the pointer while dragging a clip. Shift+wheel scrolls through time and the wheel scrolls tracks.

Over the viewer's picture, Ctrl+wheel and a pinch zoom at the pointer, and Space-drag or a middle-button drag pans.

On the picture, a Select click picks the topmost clip under the pointer, Alt-click the next one beneath, and Ctrl-click adds or removes a clip. Double-click a text clip to edit its words, or a part of a graphic or scene to [edit that part](editing.md#parts-of-a-graphic); a click then picks another part and Esc goes back to the clip. Drag a clip to move it, or any of several selected clips to move them together. Shift keeps one axis, and with snapping on it snaps to the frame, other clips, and the safe zones and grid while they show. Drag a corner handle to scale it (Shift for each axis alone, Alt to hold the opposite corner), or just outside a corner to rotate it (Shift for steps of 15°). Click a selected clip again to fill its handles: the arrow keys then nudge it 1 px, or 10 px with Shift.

Drag a file from Media, or from your file manager, onto a track to add it, or drag the source viewer's picture or waveform to add its marked part. A drop overwrites only the frames it covers. Hold Ctrl+Shift, or Cmd+Shift on macOS, while dropping to insert instead. With snapping on, the first clip on an empty timeline starts at 0:00 wherever you drop it. Drop picture above the top video track or sound below the last audio track to add a track.

A selected picture has a fade handle in each top corner. Drag it inward to set the fade's length, or back to the corner to remove the fade; Esc puts it back.

A transition is a box with a diagonal across its cut. Click it to select it, drag either end to change its length, and press Delete or Backspace to remove it. Where transitions cover a clip, its middle still picks the clip, and a clip too narrow to share takes the whole press. Zoom in to pick the transition. With linked selection on, linked transitions at the same cut follow only if their kind, length and alignment match. Turn it off with Ctrl+Shift+L to change just the selected transition.

Alt-click or Ctrl-click a clip's gain line to add a volume point, and again on a point to delete it. Drag the line to set the clip's gain, or a point to move it. Hold Shift for fine steps. A mostly sideways drag that starts on the line moves the clip instead. With several clips selected, dragging one clip's line moves every selected clip's gain by the same number of dB, and dragging a fade handle gives each of them that fade, in one undo step. In the inspector, dragging the Gain label or pressing Up and Down on a Mixed Gain moves them together too; typing a level sets them all to it.

An audio track's header shows its gain in dB. Drag the number up or down, with Shift for fine steps. Double-click it, or press Enter or F2 on it, to type a level. Alt-click it, or choose Reset gain from the header's menu, to return to 0 dB. A compact header hides the number, so use Set gain... in its menu.

In the [mixer](editing.md#mixer), Tab reaches every strip control. A focused fader moves 1 dB with Up and Down, 0.1 dB with Shift, and goes to 0 dB with Home. Shift+7 shows or hides the mixer.

Press Enter on an effect to focus its first setting. Tab and Shift+Tab cycle through the rack. Esc closes the rack and returns focus to the effect. If a menu is open, Esc closes that first.

On an audio track, the R button arms the microphone, and the microphone icon chooses the input. The armed header shows a level meter and a Record button. Record, or Ctrl+Alt+Shift+V, plays and records from the playhead. A take stops at the end of the timeline or after 30 minutes and goes on empty space on the armed track, or on a new audio track where it would overlap. One undo removes it.

Drag the divider beside the left column (300 to 560 px, kept across reloads and new windows), the seam above the timeline, or the seam under Media while it sits above the Agent to resize them. Focused, the arrow keys move them, Home and End jump to the limits, and Enter or a double-click restores the default. Tracks share the timeline's height, most of it to the main picture and its sound. Drag the bottom border of a track header to resize that track, or focus it and use Up and Down; that track and the ones above it then keep their heights, and the rest share what is left. Esc cancels a height drag. Compact, Normal and Tall in the bar's More menu set every track and clear single-track sizes.
