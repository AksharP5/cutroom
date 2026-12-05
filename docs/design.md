# Design system

Cutroom is a black room where the picture is the only thing lit. Every surface is neutral grey (`R=G=B`), so nothing tints footage. Clips keep DaVinci Resolve's colour families on the black: slate blue for picture, green for sound, violet for generated media.

Three signals carry all chrome state. Paper (`#ededed`) is you: selection, marks, In and Out, and the primary commit button. Electric blue (`#42baff`) is unaccepted agent work. Red (`#ff4f3a` for playhead and meter clip, `#ff7a6b` for `--danger`) is now or an error. Nothing in the chrome is yellow.

## Where values live

[tokens.css](../src/client/tokens.css) holds the shared colour, font, size, radius, stroke, layer, and timing values. Component styles and canvas drawing code read those tokens, keeping only single-purpose local values (such as 32px or 40px heights and the 80ms rail dwell) at their call sites. [styles.css](../src/client/styles.css) loads the tokens over a reset and defines shared controls. Area stylesheets cover [select menus](../src/client/components/select-menu.css), [the editor shell](../src/client/edit/edit.css), [the programme rail](../src/client/edit/programme-rail.css), [the inspector](../src/client/edit/inspector/inspector.css), and [the timeline](../src/client/timeline/timeline.css).

Use `@custom-media` aliases in CSS. [Vite](../vite.config.ts) expands them with Lightning CSS. Media queries cannot read custom properties, so script reads the mirrored `--breakpoint-*` tokens. Change both together in `tokens.css`.

| CSS alias  | Script threshold                         | What changes                                      |
| ---------- | ---------------------------------------- | ------------------------------------------------- |
| `--drawer` | `--breakpoint-drawer`, below 1304px wide | Inspector becomes a drawer and starts closed.     |
| `--rail`   | `--breakpoint-rail`, below 1024px wide   | Left column narrows to its minimum width.         |
| `--short`  | `--breakpoint-short`, below 960px tall   | Media shows six rows and Timing starts collapsed. |

Reuse tokens by role, not by pixel value. A radius token is never a gap, and an icon size is never padding.

## Surfaces and lines

Cutroom is dark only. Panels sit on the black ground, 6px apart (`--gap-panel`), each framed by a 1px `--panel-ring` (`rgb(255 255 255 / 0.06)`). Side panels and a loaded, unarmed viewer lift their ring to `--panel-ring-focus` (`rgb(255 255 255 / 0.36)`, 3.2:1 on the ground) when focused; the timeline is the default key target and only brightens its ring under `prefers-contrast: more`.

| Token              | Value               | Use                                                                                           |
| ------------------ | ------------------- | --------------------------------------------------------------------------------------------- |
| `--surface-ground` | `#050505`           | Window ground, viewer stage, ruler, timeline lanes, Home.                                     |
| `--surface-panel`  | `#0e0e0e`           | Panels, top and viewer bars, inspector, track heads, meters.                                  |
| `--surface-raised` | `#191919`           | Flat borderless wells: fields, composer, user chat message, secondary buttons, header notice. |
| `--surface-float`  | `#1c1c1c`           | Menus, popovers, tooltips, dialogs.                                                           |
| `--surface-active` | `#2a2a2a`           | Static backing for active segments and toggled switches.                                      |
| `--surface-hud`    | `rgb(8 8 8 / 0.92)` | Overlays on top of picture: HUD, readouts, captions, tight clip names. Never blurred.         |

Lines use white at an alpha so one token reads the same on every surface: `--line-lane` between timeline lanes, `--line-subtle` for internal hairlines, `--line-field` for wells at rest (transparent, restored to `--line-strong` under `prefers-contrast: more`), `--line` for separators and float rings, and `--line-strong` for hovered wells and dividers.

Floats and dialogs take a 1px `--edge-catch` top highlight through `--shadow-float` and `--shadow-modal`, because dark shadows disappear on `#050505`. Dialog scrims use `--scrim` (`rgb(0 0 0 / 0.6)`) with no `backdrop-filter`.

## Signals and colour

Chrome uses no yellow anywhere. The only RGB spectrum in the app lives inside the Color Grading wheel (`--grade-wheel-hues` and `--curve-*`) and the HSL secondary tool, where colour is the subject being edited.

| Signal                   | Value     | Meaning and use                                                                                                                                                                                                                                  |
| ------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--selection`, `--human` | `#ededed` | Paper. Selection outlines, brackets, armed tools, selected clip strips, In and Out, pencil marks, caret, primary button. Ink uses `--on-selection` (`#111111`), `--on-selection-meta` (`#3d3d3d`), and `--on-selection-quiet` (`#7a7a7a`).       |
| `--agent`                | `#42baff` | Electric blue. Active or unaccepted agent work only: presence square, pending ruler span (`--agent-band`, `--agent-band-shown`), working pin hatch (`--agent-hatch`, static). Ink uses `--on-agent` (`#04131f`). Never drawn on a timeline lane. |
| `--accepted`             | `#8a8a8a` | Accepted agent work turns neutral tertiary.                                                                                                                                                                                                      |
| `--playhead`             | `#ff4f3a` | Playhead head and stem, and audio meter clip.                                                                                                                                                                                                    |
| `--danger`               | `#ff7a6b` | Errors, refused-edit brackets, destructive actions, and offline media.                                                                                                                                                                           |

Clips follow Resolve's families: slate blue for picture and stills (`--clip-video` `#5578c8`), green for all sound (`--clip-audio` `#3f9a63`), and violet for titles, generators, compositions, and adjustment clips (`--clip-comp` `#a078d2`). Each clip draws a 2px rail in its family's mid tone, a near-black body (`--clip-*-body`), and a dark name strip (`--clip-*-head`). Offline clips switch to `--clip-offline-body` with a `--danger` rail and label.

Marker flags use grey, green, violet, rose, or teal (`--marker-teal` `#6dbdb5`). Legacy projects with a stored `yellow` marker key render as teal without altering project data.

Code syntax in the code editor and chat code blocks uses `--code-keyword`, `--code-name`, `--code-attribute`, `--code-string`, and `--code-number` (teal). Keep that palette out of UI controls.

## Typography and icons

Inter (`--font-sans`) is the interface face, with `--font-features` (`calt`, `ss03`) on `:root` so colons centre between digits and quotes are round. The interface uses 13px (`--type-sm` and `--type-md`), weights 400, 500, and 600, and nothing smaller than 11px (`--type-2xs`).

Tabular figures (`--font-num`, declared as `"Inter Tabular"` over the same variable font file) belong only on numbers: timecode, durations, gains, counts, and numeric fields. Never enable `tnum` on `:root`, because Inter's tabular figures also widen hyphens, colons, and periods in filenames. Fixed dB scales on meters and mixer strips stay in `--font-sans`. Words beside digits (such as `clips` or `Offline` in `.tl-count`) stay in Inter while the digits use `--font-num`.

Martian Mono (`--font-code` at `--stretch-code: 87.5%`) belongs only on code, file paths, and commands. Keyboard shortcuts in `<kbd>` use `--font-sans`.

| Token            | Size | Use                                                                         |
| ---------------- | ---: | --------------------------------------------------------------------------- |
| `--type-2xs`     | 11px | Ruler labels, marker names, clip names, track IDs, meter scale, run counts. |
| `--type-xs`      | 12px | Metadata, durations, key names, inspector labels, code blocks.              |
| `--type-sm`      | 13px | Rows, controls, tabs, section heads, fields (18px line height).             |
| `--type-md`      | 13px | Chat body, dialog body, project names, HUD (19px line height).              |
| `--type-lg`      | 15px | Dialog titles, Projects heading on Home.                                    |
| `--type-clock`   | 18px | Transport timecode.                                                         |
| `--type-display` | 20px | Home display heading.                                                       |

Timecode renders as `HH:MM:SS:FF` through [TimecodeText.tsx](../src/client/components/TimecodeText.tsx) inside a `--font-num` parent, quieting leading zero groups with `--text-quiet` (or `--on-selection-quiet` on paper).

Icons come from `@phosphor-icons/react` in Regular weight, switching to Fill for active toggles. Sizes are `--icon-xs` 10px, `--icon-sm` 12px, `--icon-md` 14px, `--icon-lg` 16px, and `--icon-xl` 18px.

## Timeline, viewer, and feedback

Shared heights keep panel edges aligned: `--size-bar` 44px for the editor bar, `--size-tab-row` 38px, `--size-panel-head` 34px, `--size-section-head` 30px, `--size-inspector-head` 44px, `--size-inspector-row` 28px, `--size-field` 24px, `--size-row` 28px, `--size-media-row` 30px, `--size-ledger-row` 24px, and `--size-ruler` 32px.

Radii scale at roughly a quarter of element height: `--radius-clip` 2px, `--radius-inner` 4px, `--radius-control` 6px, `--radius-chip` 8px, `--radius-panel` 10px, `--radius-float` 10px, and `--radius-modal` 14px. The picture frame is square.

Layers from back to front are `--z-clip` 1, `--z-clip-selected` 2, `--z-range-lines` 3, `--z-playhead` 4, `--z-track-heads` 5, `--z-workspace-divider` 10, `--z-popover` 20, `--z-toast` 30, and `--z-modal` 41.

- **Track roles and waveforms.** Sound tracks carry explicit roles shown in track headers. Dialogue and Voiceover waveforms rise from the lane floor (`--wave-vo` on `--clip-vo-body`). Music and Effects waveforms stay centred (`--wave-audio` on `--clip-audio-body`).
- **Clip runs and edges.** Picture fills the clip under its 2px rail. Cuts draw a 1px notch below 16px wide and a 1px gap above. Eligible same-source clips averaging under 6px per clip share one body. A run needs at least 60px total to show a label, and its count hides when the filename needs the space. Hovering a clip edge switches to a dedicated trim or roll edge cursor.
- **Trim readout and ruler skim.** Dragging a cut places the trim readout directly beside the held edge. Dwelling on the ruler (`--delay-skim` 120ms) opens a 128x72 frame preview, and dwelling on the programme rail (80ms) opens a `--size-preview-w` by `--size-preview-h` (176x99) frame preview without moving the playhead; both shrink proportionally when space is tight.
- **Refusals and return motion.** A refused keyboard edit flashes a `--danger` bracket on the blocked cut (`--duration-refuse-hold` 400ms, then `--duration-refuse` 200ms fade) and names the reason in the viewer HUD. A refused drag slides held clips back over `--duration-settle` (300ms) using `--spring-settle`. Ordinary edits, zoom keys, Fit, and paging land in one frame (`--duration-instant` 0ms).
- **Fullscreen viewer.** Fullscreen transport sits over `--stage-fade` at the bottom of the stage and fades out on idle (`--duration-fullscreen-in` 160ms, `--duration-fullscreen-out` 120ms).

## Panels and sheets

- **Agent chat.** User messages sit in flat `--surface-raised` wells with a 2px `--human` rule. Consecutive tool calls fold into collapsible step groups. Pending agent edits surface through the Review tab handoff, linked to blue spans in the ruler.
- **Sheets and dialogs.** Export, Settings, and Keyboard Shortcuts open as black-room dialogs on `--surface-float` over `--scrim`, restoring focus to their trigger on close through [Modal.tsx](../src/client/components/Modal.tsx).
- **Wells and buttons.** Inputs, secondary buttons, and notices use flat borderless `--surface-raised` fills. Text inputs and secondary buttons gain a 1px `--line-strong` inset edge on hover, and interactive controls add a 7% white `--overlay-hover` layer on a `::before` pseudo-element; press scales to `--press-scale` (0.96) over `--duration-press` (90ms). Shared `.primary-button` controls use `--text-primary` background with `--surface-ground` ink, while modal primary buttons override them to `--selection` and `--on-selection`.

## Invariants

- **Contrast floor.** [tests/token-contrast.test.ts](../tests/token-contrast.test.ts) parses `tokens.css` directly and enforces WCAG 2.x contrast on an explicit list of foreground and surface pairs: at least 4.5:1 for regular text, and at least 3:1 for UI marks, `--panel-ring-focus`, and quiet timecode zeros (`--text-quiet`, `--on-selection-quiet`). It also checks CIEDE2000 deltaE greater than 22 between `--agent` blue and `--selection`, `--human`, `--playhead`, `--danger`, the four clip rails, the four non-offline clip bodies and heads, waveforms, `--clip-comp-text`, and all five markers.
- **Keyboard focus.** Standard focusable controls show a paper focus ring (`--focus-ring-color`, 2px width, 1px offset) via `:focus-visible`. Track resize handles and pins use an inset `-1px` offset, media rows use an inset `-2px` offset, and media/workspace dividers show a 2px `--focus-ring-color` line along the seam. Side panels and a loaded, unarmed viewer show `--panel-ring-focus` when focused; the timeline panel ring brightens only under `prefers-contrast: more`.
- **Zero perpetual CSS animations.** Keep CSS animations tied to user action or scroll position (never perpetual loops) and limited to `transform` and `opacity` (aside from the one-shot `background-color` fade when an agent span is shown on the ruler). Never ship spinners, pulses, shimmers, or skeleton sweeps. Under `prefers-reduced-motion: reduce`, remove translation and scaling, zero `--duration-settle` and other move timings, and keep remaining opacity fades short.
- **No `backdrop-filter` over playing video.** HUD chips, readouts, tooltips, scrims, and fullscreen controls use solid or translucent dark fills (`--surface-hud`, `--scrim`, `--stage-fade`), never backdrop blur.
