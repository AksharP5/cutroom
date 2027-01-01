# Design system

Every surface is neutral grey (`R=G=B`), so nothing tints footage. Clip colours distinguish picture, sound and generated media.

Three signals carry all chrome state. Paper is you: selection, marks, In and Out, and the primary commit button. Working pins are hatched. Agent edits use grey lines and dots on the ruler and sparse dashes on the programme rail. Red is now or an error. Indigo is reserved for the active Send button in Agent. Nothing in the chrome is yellow.

## Where values live

[tokens.css](../src/client/tokens.css) holds the shared colour, font, size, radius, stroke, layer, and timing values. Component styles and canvas drawing code read those tokens and keep only single-purpose local values at their call sites. [styles.css](../src/client/styles.css) loads the tokens over a reset and defines shared controls. Area stylesheets cover [select menus](../src/client/components/select-menu.css), [the editor shell](../src/client/edit/edit.css), [the programme rail](../src/client/edit/programme-rail.css), [the inspector](../src/client/edit/inspector/inspector.css), and [the timeline](../src/client/timeline/timeline.css).

Use `@custom-media` aliases in CSS. [Vite](../vite.config.ts) expands them with Lightning CSS. Media queries cannot read custom properties, so script reads the mirrored `--breakpoint-*` tokens.

| CSS alias  | Script threshold      | What changes                                       |
| ---------- | --------------------- | -------------------------------------------------- |
| `--drawer` | `--breakpoint-drawer` | Inspector becomes a drawer and starts closed.      |
| `--rail`   | `--breakpoint-rail`   | Left column narrows to its minimum width.          |
| `--short`  | `--breakpoint-short`  | Media shows five rows and Timing starts collapsed. |

Reuse tokens by role, not by pixel value. A radius token is never a gap, and an icon size is never padding.

## Surfaces and lines

Cutroom is dark only. Panels sit on the black ground, `--gap-panel` apart, each framed by a `--panel-ring`. Side panels lift their ring to `--panel-ring-active` while they have the keys, and to `--panel-ring-focus` while a control in them shows its own focus ring; a loaded, unarmed viewer uses `--panel-ring-focus`; the timeline is the default key target and only brightens its ring under `prefers-contrast: more`.

| Token                | Use                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------- |
| `--surface-ground`   | Window ground, viewer stage, ruler, timeline lanes, Home.                             |
| `--surface-panel`    | Panels, top and viewer bars, inspector, track heads, meters.                          |
| `--surface-raised`   | Flat wells for fields, secondary buttons and the notice.                              |
| `--surface-float`    | Menus, popovers, tooltips, dialogs.                                                   |
| `--surface-composer` | Agent message input with a single outline around the draft and its controls.          |
| `--surface-ask`      | Your messages in the chat.                                                            |
| `--surface-active`   | Static backing for active segments and toggled switches.                              |
| `--surface-hud`      | Overlays on top of picture: HUD, readouts, captions, tight clip names. Never blurred. |

The left column is one full-height panel whose tabs choose the Agent, Review, Script or Media; with Media above, it is Media over the other three, as two panels. Tab names, lists, notes and the script start and end on one `--panel-edge`, the chat's own: 14px, or 20px in a panel 400px and wider. Media's own views are segments in a well, so they never read as a second row of tabs. A review row reads in order: what you asked, what the agent says, then Accept and Reject. Its two buttons, Media above and Left panel, end the project's cell and keep their place in every layout. Closed, the column leaves that cell over the editor's head row. The picture sits on the window with no panel. In Focus the column defaults to 30% of the window, from `--width-left-min` to 440px, and the inspector starts closed beside it until you choose otherwise; with Media above it defaults to `--width-left-base`. The project's cell is never wider than `--width-left-base`, so its buttons stay put as the column changes. The header is a row of its own, and nothing but its controls and the notice is ever in it: the picture starts below it in every layout and format, fitted or zoomed. A fitted picture's top edge is level with the side panel's, `--gap-panel` under the row. The bar under the picture groups by what each control acts on: the clock, the length and Timeline or Source over the track heads, a round Play centred under the picture between Previous edit and Next edit, with the volume, Fit and Fullscreen beside them, then the timeline's tools, Add title, switches, zoom and More. The shuttle speed sits on Play's shoulder, so it takes no room. The volume's line is lit up to its thumb and the timeline's zoom is a bare line, so neither is taken for the other. The notice shows in the header's free middle, on up to two lines. It never covers the picture or a control, and nothing moves when it appears. The clock, the length, Play, both edit buttons, the speaker, Fit and More stay at every usual window size. A narrow left half drops the length's leading zeros, then turns Timeline and Source into icons, then shrinks the clock. A narrow right half drops the zoom slider, then the volume's, which opens from the speaker, then folds the switches, the tools and Fullscreen into More. A source's marks take the zoom slider's room.

Lines use white at an alpha so one token reads the same on every surface: `--line-lane` between timeline lanes, `--line-subtle` for internal hairlines, `--line-field` for wells at rest (transparent, restored to `--line-strong` under `prefers-contrast: more`), `--line` for separators and float rings, and `--line-strong` for hovered wells and dividers.

Floats and dialogs take a 1px `--edge-catch` top highlight through `--shadow-float` and `--shadow-modal`, because dark shadows disappear on the ground. Dialog scrims use `--scrim`.

## Signals and colour

The only RGB spectrum in the app lives inside the Color Grading wheel (`--grade-wheel-hues` and `--curve-*`) and the HSL secondary tool, where colour is the subject being edited.

| Signal                   | Meaning and use                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--selection`, `--human` | Paper. Selection outlines, brackets, armed tools, selected clip strips, In and Out, pencil marks, caret, primary button. Ink uses `--on-selection`, `--on-selection-meta`, and `--on-selection-quiet`. |
| `--agent`                | Hatching on status squares and working pins, sparse dashes on the row rule and programme rail. On the ruler, `--agent-ruler` marks changed clips and `--agent-cut` marks cuts.                         |
| `--accepted`             | Accepted notes turn neutral tertiary.                                                                                                                                                                  |
| `--playhead`             | Playhead head and stem, and audio meter clip.                                                                                                                                                          |
| `--danger`               | Errors, refused-edit brackets, destructive actions, and offline media.                                                                                                                                 |

Use slate blue for picture and stills (`--clip-video`), green for sound (`--clip-audio`), and violet for titles, generators, compositions, and adjustment clips (`--clip-comp`). Each clip draws a rail in its family's mid tone, a near-black body (`--clip-*-body`), and a dark name strip (`--clip-*-head`). Offline clips switch to `--clip-offline-body` with a `--danger` rail and label.

Marker flags use grey, green, violet, rose, or teal (`--marker-teal`). Legacy projects with a stored `yellow` marker key render as teal without altering project data.

Code syntax in the code editor and chat code blocks uses `--code-keyword`, `--code-name`, `--code-attribute`, `--code-string`, and `--code-number` (teal). Keep that palette out of UI controls.

## Typography and icons

Inter (`--font-sans`) is the interface face, with `--font-features` (`calt`, `ss03`) on `:root` so colons centre between digits and quotes are round. The interface reads `--type-sm` and `--type-md`, weights 400, 500, and 600, and nothing smaller than `--type-2xs` except where there is least room (`--type-lane`).

Tabular figures (`--font-num`, declared as `"Inter Tabular"` over the same variable font file) belong only on numbers: timecode, durations, gains, counts, and numeric fields. Never enable `tnum` on `:root`, because Inter's tabular figures also widen hyphens, colons, and periods in filenames. Fixed dB scales on meters and mixer strips stay in `--font-sans`. Words beside digits (such as `clips` or `Offline` in `.tl-count`) stay in Inter while the digits use `--font-num`.

Martian Mono (`--font-code` at `--stretch-code`) belongs only on code, file paths, and commands. Keyboard shortcuts in `<kbd>` use `--font-sans`.

| Token            | Use                                                                         |
| ---------------- | --------------------------------------------------------------------------- |
| `--type-2xs`     | Ruler labels, marker names, clip names, track IDs, meter scale, run counts. |
| `--type-lane`    | Caption lines in a lane, the mixer's fader scale, paired timecodes.         |
| `--type-xs`      | Metadata, durations, key names, inspector labels, code blocks.              |
| `--type-sm`      | Rows, controls, tabs, section heads, fields.                                |
| `--type-md`      | Chat body, dialog body, project names, HUD.                                 |
| `--type-lg`      | Dialog titles.                                                              |
| `--type-clock`   | Transport timecode.                                                         |
| `--type-display` | An empty project's heading.                                                 |
| `--type-title`   | Projects heading on Home.                                                   |

Timecode renders as `HH:MM:SS:FF` through [TimecodeText.tsx](../src/client/components/TimecodeText.tsx) inside a `--font-num` parent, quieting leading zero groups with `--text-quiet` (or `--on-selection-quiet` on paper).

Icons come from `@phosphor-icons/react` in Regular weight, switching to Fill for active toggles. Sizes run from `--icon-xs` to `--icon-xl`.

## Timeline, viewer, and feedback

Shared heights keep panel edges aligned: `--size-bar` for the header, `--size-transport` for the bar under the picture, `--size-tab-row`, `--size-panel-head`, `--size-section-head`, `--size-inspector-head`, `--size-inspector-section`, `--size-inspector-row`, `--size-field`, `--size-row`, `--size-media-row`, `--size-ledger-row`, and `--size-ruler`.

Radii scale at roughly a quarter of element height, from `--radius-clip` to `--radius-modal`. The picture frame is square.

Layers from back to front are `--z-clip`, `--z-clip-selected`, `--z-range-lines`, `--z-playhead`, `--z-track-heads`, `--z-workspace-divider`, `--z-popover`, `--z-toast`, and `--z-modal`.

- **Track roles and waveforms.** Sound tracks carry explicit roles shown in track headers. Dialogue and Voiceover waveforms rise from the lane floor (`--wave-vo` on `--clip-vo-body`). Music and Effects waveforms stay centred (`--wave-audio` on `--clip-audio-body`). A beat found in a song is a `--clip-beat` hairline through its body, brighter for a stronger beat.
- **Track heights.** At Normal, tracks share the timeline's height: V1 and A1 first, then the other picture tracks, then the other sound, each between a least and a most. A height you drag stays yours, and so do the heights of the tracks above it, so the edge follows the pointer. A little ground stays under the last track for a file dropped as new sound.
- **Clip runs and edges.** Picture fills the clip under its rail; in a lane 52px or taller it starts under a full-width name strip in the clip's family. Cuts draw a 1px notch on clips under 16px wide and a 2px gap on wider ones. A title too narrow for its words is a solid mark in its family's colour. An isolated sound under 3px wide uses its rail colour down the lane so a quiet click stays visible at Fit. Selected, a clip takes a 2px paper outline and a paper strip. When several clips are selected on a track, media under 16px wide shows just the top and bottom edges with a light tint so the picture and waveform stay visible. A shared name strip turns paper when the whole run is selected. Eligible same-source clips averaging under `--size-clip-run` per clip share one body, which stays whole while a drag or its settle moves clips on another lane. A run needs 60px to show a label. Its count yields to the filename, and both yield to a selected cut’s name when space runs out. Hovering or selecting a narrow clip keeps its name and duration inside the visible timeline. Hovering a clip edge switches to a dedicated trim or roll edge cursor.
- **Keyframe rows.** An open clip shows a 22px row for each animated property on `--surface-panel` under its lane, only as wide as the clip, with the names in the track head. Keyframes are outlined and fill with paper when selected; a held one is square, and the line after it is dashed. One clip is open at a time. Pressing a line opens its easing on `--surface-float`, below the row when it fits so the picture stays in view.
- **Trim readout and ruler skim.** Dragging a cut places the trim readout directly beside the held edge. Dwelling on the ruler (`--delay-skim`) opens a frame preview, and dwelling on the programme rail opens a `--size-preview-w` by `--size-preview-h` frame preview without moving the playhead; both shrink proportionally when space is tight.
- **Refusals and return motion.** A refused keyboard edit flashes a `--danger` bracket on the blocked cut (`--duration-refuse-hold`, then a `--duration-refuse` fade) and names the reason in the viewer HUD. While a drag is over a lane that refuses it, the readout beside the pointer names the reason in `--danger`, such as "Picture can't go on A1". Released there, held clips slide back over `--duration-settle` using `--spring-settle`, and the notice repeats the reason for `--duration-toast-hold`. Ordinary edits, zoom keys, Fit, and paging land in one frame (`--duration-instant`).
- **Fullscreen viewer.** Fullscreen transport sits over `--stage-fade` at the bottom of the stage and fades out on idle (`--duration-fullscreen-in`, `--duration-fullscreen-out`).

## Panels and sheets

- **Script actions.** Word counts, the agent and Clear share a summary row. Cut, Listen, Hide and Restore stay together below it. Switching Listen to Stop preserves the button positions. Tabbing between the pinned controls and opening or closing Find keep the current passage in place. When a mixed selection also has pauses to tighten, the extra controls open above the actions so the buttons stay under the pointer.
- **Agent chat.** Your messages are `--surface-ask` bubbles at the right and the agent's replies are plain text at the left, with a wider gap above each message so turns read apart. Panels 400px and wider read at 14/23 with 20px edges; narrower ones keep 13/20. The composer keeps the attachment and picture tools on the left, the model and Send on the right. A stronger focus ring appears when the system requests extra contrast. Consecutive tool calls fold into collapsible step groups set a step quieter than the replies, in 12px tertiary; project edits stay primary. While **Review → Agent edits** is open, the ruler marks changed clips with thin grey lines and cuts with dots. Otherwise, jumping to a change briefly highlights just that change. Only notes contribute to the Review count.
- **Menus.** A press outside a menu closes it. A left press goes no further, so dismissing a menu never selects, seeks or focuses what is under it; a right press goes on and opens its own menu. Closed by the pointer, a menu fades to `--modal-scale` over `--duration-panel-out`; closed by a key, it goes in one frame.
- **Sheets and dialogs.** Export, Settings, and Keyboard Shortcuts open as black-room dialogs on `--surface-panel` over `--scrim`, so their `--surface-raised` wells stay lighter than the dialog. [Modal.tsx](../src/client/components/Modal.tsx) dismisses the dialog and scrim immediately on Close, Cancel, a click outside or Escape, returning focus to the trigger so the next click or key reaches the editor.
- **Tooltips.** Name an icon button with `data-tip`, and its shortcut with `data-tip-keys`; [Tooltip.tsx](../src/client/components/Tooltip.tsx) draws one shared popover on `--surface-float`. The first waits `--delay-tooltip`, the next opens at once, and a press, key or scroll removes it. Set `data-tip-above` on a control or group to keep the line below it clear when there is room above.
- **Wells and buttons.** Inputs, secondary buttons, and notices use flat borderless `--surface-raised` fills. Text inputs and secondary buttons gain a 1px `--line-strong` inset edge on hover, and interactive controls add an `--overlay-hover` layer on a `::before` pseudo-element. Pressing a button or icon button scales it to `--press-scale` over `--duration-press` and releases over `--duration-fade`; a pressed row, menu row, word or select keeps its size and steps its layer up to `--overlay-press`. Shared `.primary-button` controls use `--text-primary` background with `--surface-ground` ink, while modal primary buttons override them to `--selection` and `--on-selection`.

## Invariants

- **Keyboard focus.** Standard focusable controls show a paper focus ring (`--focus-ring-color`, 2px width, 1px offset) via `:focus-visible`. A button pressed with the pointer shows none when a shortcut or a modifier key follows; Tab, or an arrow that moves within the control, brings it back. In Script, a 1px ring follows the text color and sits clear of the letters, even on a single “I”. High contrast thickens it to 2px. Text fields in dialogs show a 1px inset `--glyph` edge and the caret instead, and keep the paper ring under `prefers-contrast: more`. Track resize handles and pins use an inset `-1px` offset, media rows use an inset `-2px` offset, and media/workspace dividers show a 2px `--focus-ring-color` line along the seam. Side panels show `--panel-ring-focus` around a control the keyboard reached and `--panel-ring-active` otherwise, and a loaded, unarmed viewer shows `--panel-ring-focus`; the timeline panel ring brightens only under `prefers-contrast: more`.
- **Motion answers the user.** CSS animations follow a user action or scroll position. Never ship spinners, pulses, shimmers, or skeleton sweeps. Under `prefers-reduced-motion: reduce`, remove translation and scaling, zero `--duration-settle` and other move timings, and keep remaining opacity fades short. Switch disclosure arrows in chat and export errors instantly instead of animating the turn.
