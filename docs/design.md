# Design system

Cutroom is a black room with the picture as the only thing lit.
Its surfaces have zero chroma so footage supplies the colour. Clips keep DaVinci Resolve's colour families, tuned for the black: blue is picture, green is sound, violet is anything generated.
Three signals, one meaning each. Paper is you: what you hold, what you marked, what you wrote, and the one button that commits. Blue is an agent, until you accept its work. Red is now: the playhead, and errors. Nothing in the interface is yellow.
Flat panels meet at 1px seams without cards, pills, panel shadows, or decorative gradients.
Selection is paper with bracket ends, and numbers are mono and tabular, with quiet leading zeros in timecode.
The interface shows state first, so default controls stay quiet and secondary actions can appear on approach.

## Where values live

[Tokens](../src/client/tokens.css) are the source of truth for colour, type, space, size, radius, stroke, layer, and motion.
Read the tokens in component CSS and in code that draws UI. Keep fixed colours, sizes, durations, and z-index values out of components.
[Shared styles](../src/client/styles.css) import the tokens over a base reset and define the common controls.
[Menu styles](../src/client/components/select-menu.css), [editor styles](../src/client/edit/edit.css), [inspector styles](../src/client/edit/inspector/inspector.css), and [timeline styles](../src/client/timeline/timeline.css) cover their own areas.

Use the `@custom-media` aliases in CSS. [Vite](../vite.config.ts) expands them with Lightning CSS.
Media queries cannot read custom properties, so script uses the mirrored `--breakpoint-*` properties where it needs the same threshold.
Update both declarations together in `tokens.css`.

| CSS alias  | Script threshold                         | What changes                                      |
| ---------- | ---------------------------------------- | ------------------------------------------------- |
| `--drawer` | `--breakpoint-drawer`, below 1304px wide | Inspector becomes a drawer and starts closed.     |
| `--rail`   | `--breakpoint-rail`, below 1024px wide   | The left column narrows to its minimum width.     |
| `--short`  | `--breakpoint-short`, below 960px tall   | Media shows six rows and Timing starts collapsed. |

Reuse the closest token first, by meaning and not by number: a radius token is never a gap, and an icon size is never a padding. Space inside a component uses the `--space-*` scale where a step fits and a plain pixel value where the layout needs one in between, as the shared styles already do. If a new value is needed more than once, extend the nearest scale with a name that describes its role and can be reused.
Measure WCAG contrast for each new foreground and background pair, including interactive overlays where they apply, and record the ratios in the token comment. Keep one-off values out of the scale.

## Colour

Cutroom is dark only by design. The picture is the one light in the room, so every surface is neutral and the darkest plane is the one the picture sits in.

| Surface            | Use                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------- |
| `--surface-ground` | The window: the stage around the picture, the ruler, the lanes, and Home.                   |
| `--surface-panel`  | Panels, bars, the inspector, and track heads.                                               |
| `--surface-raised` | Wells: fields, the composer, a secondary button, and the header notice. No outline at rest. |
| `--surface-float`  | Menus, popovers, tooltips, toasts, and dialogs.                                             |
| `--surface-active` | Static backing for armed tools and active segments.                                         |
| `--surface-hud`    | Anything drawn over the picture. It is never blurred, because the picture may be playing.   |

Lines are white at an alpha, so one token reads the same on every surface. Use `--line-lane` between timeline lanes, `--line-subtle` for hairlines in and between panels, `--line-field` for a well's edge at rest (transparent: the fill is the edge, and `prefers-contrast: more` brings it back), `--line` for separators and the ring on a float, and `--line-strong` for a hovered edge. Floats and dialogs also take a 1px `--edge-catch` along their top, from `--shadow-float` and `--shadow-modal`, because a black shadow cannot lift them off a near-black page.
Set a readable foreground directly. Never fade a row to make its contents secondary. The timeline dims locked lane content and desaturates and dims disabled clips to show that they are inactive.

The contrast ratios below are measured from `tokens.css` by [tests/token-contrast.test.ts](../tests/token-contrast.test.ts), which fails a text pair under 4.5:1 and a mark under 3:1. Hover and press are measured over the panel.

| Foreground         | Use                                | Well | Panel | Raised | Float | Hover | Press |
| ------------------ | ---------------------------------- | ---: | ----: | -----: | ----: | ----: | ----: |
| `--text-primary`   | Labels, body, and current values   | 17.4 |  16.5 |   15.0 |  14.6 |  14.1 |  12.4 |
| `--text-secondary` | Supporting text and quiet controls |  8.6 |   8.1 |    7.4 |   7.2 |   6.9 |   6.1 |
| `--text-tertiary`  | Hints and low-priority metadata    |  5.9 |   5.6 |    5.1 |   4.9 |       |       |
| `--text-quiet`     | Quiet timecode groups only         |  3.8 |   3.6 |    3.3 |   3.1 |       |       |
| `--glyph`          | Idle icons, major ticks, unchecked |  4.1 |   3.9 |    3.6 |   3.4 |   3.3 |       |

Tertiary text becomes secondary on a hovered, pressed, or active backing, so it is never measured there.
Reserve `--glyph-faint` for decoration that carries no meaning, such as minor ticks, grips, and the mark in an empty project’s poster.

| Signal        | Meaning and use                                                                                                                                                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--human`     | Paper, as `--selection`: your marks, including notes, In and Out, your pencil on the picture, the message rule, and the caret. Use `--on-human` for ink on paper.                                                                                                 |
| `--agent`     | Blue marks active or unaccepted agent work, including the presence square and the span over pending agent edits in the ruler (`--agent-band` fills it). Use `--on-agent` for ink on blue. Nothing on a lane is electric blue, and an agent never draws on a lane. |
| `--playhead`  | Red for the playhead and the meter's clipping indication.                                                                                                                                                                                                         |
| `--danger`    | Red for errors and destructive actions, including missing media.                                                                                                                                                                                                  |
| `--selection` | Paper for selection, brackets, and armed tools. Use `--on-selection` and `--on-selection-meta` for text and metadata on paper.                                                                                                                                    |
| `--accepted`  | Neutral tertiary tone. Accepted notes use hollow pins and struck text, and accepted edits lose their blue span.                                                                                                                                                   |

Clips use Resolve's families so an editor moving from Resolve reads the timeline at once: picture and stills blue, all sound green (the sound recorded with a picture included), titles, generators and compositions violet. A clip is a 2px `--clip-*` rail in its family's mid tone, a `--clip-*-body` and a `--clip-*-head` name strip in the same hue taken down to near black, and its picture or its wave; the rail is the only saturated part. Speech stands on the lane floor and a music bed is centred, one step darker. A name over a filmstrip or a wave sits on its family's strip tone. Picture is a slate blue, half the chroma of the agent's electric blue, and the contrast test keeps the agent more than 22 (CIEDE2000) from paper, red and every rail, body, strip, wave and marker; the closest are the video rail at 23.0 and teal at 22.8.
Keep clip colours out of action, selection, and status cues.

Marker flags use grey, green, violet, rose, or teal; their names are secondary text. A stored `yellow` marker shows as teal, so no project changes. Keep those colours for markers, and reserve paper, the agent blue, and the error and playhead reds for their own signals.
Wherever source is shown, in the code editor or in a code block in chat, use `--code-keyword`, `--code-name`, `--code-attribute`, `--code-string`, and `--code-number` for syntax. Keep that palette out of everything else.

## Type

Inter is the reading face, with `--font-features` (`calt`, `ss03`) on the root: a colon sits centred between digits and quotes are round.
Numbers use `--font-num`, the same Inter file declared again as "Inter Tabular" with tabular figures, so a value keeps its width as it changes. Use it, or `.mono`, for timecode, lengths, gains, counts and field values.
Never set tabular figures on the root: Inter's `tnum` also widens the hyphen, colon and point, so names spread (`talking-head-take-3.mkv` grows 7 px at 12 px). Fixed scales whose labels never change, like the meter's and the mixer's dB marks, use the reading face, because a tabular minus is a figure wide and would push "-48" out of its slot.
Code, file paths and commands use `--font-code`, Martian Mono at `--stretch-code`. Keys in `<kbd>` are words and use the reading face.
Use regular 400 for body, medium 500 for controls and values, and semibold 600 for titles and tabs. Nothing in the interface is smaller than 11px.

| Token          | Size / line | Use                                                                     |
| -------------- | ----------: | ----------------------------------------------------------------------- |
| `--type-2xs`   |        11px | Ruler labels, marker names, clip names, track IDs, meter scale, counts. |
| `--type-xs`    |        12px | Metadata, lengths, key names, status, and inspector labels.             |
| `--type-sm`    | 13px / 18px | Rows, controls, tabs, section heads, and every field.                   |
| `--type-md`    | 13px / 19px | Chat, dialog body, project names, and the HUD.                          |
| `--type-lg`    |        15px | Dialog titles.                                                          |
| `--type-clock` |        18px | Current time in the transport.                                          |

Display timeline timecode as `HH:MM:SS:FF`. Put [TimecodeText](../src/client/components/TimecodeText.tsx) inside a `--font-num` parent for readouts.
It keeps the whole value in the text and quiets leading zero groups. Use its `trailing` option where the ruler recesses a zero frames group.
The selection styles provide `--on-selection-quiet` for those zeros on paper.

Use [Phosphor](../src/client/main.tsx) through `@phosphor-icons/react`. Regular is the default. Toggles such as the editor tools and loop switch to Fill to show state without spending a signal colour.
The icon sizes are `--icon-xs` 10px, `--icon-sm` 12px, `--icon-md` 14px, and `--icon-lg` 16px.

## Space, shape, and layers

Use the 4px spacing unit and its `--space-*` scale. Match shared row heights so edges line up across panels.

| Element                               | Token and size                                                        |
| ------------------------------------- | --------------------------------------------------------------------- |
| Header and workspace tabs             | `--size-header` 40px, `--size-tab-row` 36px                           |
| Panel head and inspector section head | `--size-panel-head` 34px, `--size-section-head` 30px                  |
| Standard, media, and ledger rows      | `--size-row` 28px, `--size-media-row` 30px, `--size-ledger-row` 24px  |
| Inspector row and field               | `--size-inspector-row` 26px, `--size-field` 22px                      |
| Tool row, transport, and status       | `--size-tool-row` 32px, `--size-transport` 40px, `--size-status` 24px |

Radii are about a quarter of the height: `--radius-clip` 2px for clips and thumbnails, `--radius-control` 6px for controls and fields, `--radius-chip` 8px for readouts over the picture, `--radius-float` 10px for floating UI, and `--radius-modal` 14px for dialogs. A part inside a control uses `--radius-inner` 4px so the corners stay concentric. The picture is square.
Hairlines, selection outlines, and the playhead stem use 1px. Bracket ends, clip rails, agent and tab underlines, and the human message rule use 2px.
Drawing on the picture uses `--stroke-pencil` 3px on `--stroke-pencil-casing` 7px so the mark reads over footage.

From back to front, the layer tokens are clip 1, selected clip 2, range lines 3, playhead 4, track heads 5, popover 20, toast 30, scrim 40, and modal 41.
Use the existing layer by role. Shared menus and dialogs use the browser's top layer via popover and dialog, respectively.

### Timeline clip detail

Picture fills the clip under its rail. Narrower than 48 px, a picture uses one tile cropped around
the centre of its source frame. Audio fills the same space with its waveform.
Linked dialogue and voiceover rise from the bottom of the body. Music and effects stay centred.

Adjacent clips from one source share a name at the visible left edge of their run. The label shows
from 60 px. It adds a count when the cuts are close together and the count fits. Point at or select
a clip to read its own name and duration. A cut leaves a notch in the rail below 16 px and a one-pixel gap above that. When clips
average under 6 px across a run, the filmstrip or waveform continues across its cuts. Each clip can
still be selected and edited on its own.

## Motion

Motion confirms an action or shows a completed edit. Animate transform and opacity only. Use shorter exits than entrances. `--ease-exit` is the ease-out curve, so an exit starts moving at once.
Selection, tool arming, and keyboard feedback are instant. A keyboard edit can still show what moved after it lands.
Avoid spinners, pulses, shimmer, and skeleton sweeps. Agent presence uses a static mark and elapsed clock. A working review pin can use `--agent-hatch` in a small layer with no text on the hatch.

| Feedback                      | Duration tokens                                                                           | Easing                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Selection and arming          | `--duration-instant` 0ms                                                                  | None                                                   |
| Hover and press               | `--duration-hover` 120ms, `--duration-press` 90ms                                         | `--ease-fade` for hover, `--ease-out` for press        |
| Panel and menu entry and exit | `--duration-panel-in` 140ms, `--duration-panel-out` 100ms                                 | `--ease-out` in, `--ease-exit` out                     |
| Edits, zoom keys, Fit, paging | None: the timeline lands in the frame of the key                                          | None                                                   |
| Seam mark after a key's edit  | `--duration-seam` 240ms, at `--seam-opacity` 0.7                                          | `--ease-out`, opacity of one 3 px line per lane it cut |
| A refused drop returning      | `--duration-return` 220ms                                                                 | `--ease-in-out` for things already on screen           |
| Short fades and note overlays | `--duration-fade` 160ms, `--duration-note-fade` 200ms                                     | `--ease-fade` for generic opacity changes              |
| Toast entry, exit, and hold   | `--duration-toast-in` 180ms, `--duration-toast-out` 120ms, `--duration-toast-hold` 4000ms | `--ease-out` in, `--ease-exit` out                     |
| Dialog entry                  | `--duration-modal-in` 200ms                                                               | `--ease-out`                                           |

Under `prefers-reduced-motion`, the tokens remove entry offsets and scale changes, zero the refused drop's return, indicator, and strike durations, hold the seam mark without a fade, and shorten panel, toast, and dialog entrances to 80ms.
Follow that policy for new controls. Remove translation and scaling and keep any remaining fade short.

## Components

Start with the shared classes in `styles.css`. Use the component when it owns behaviour such as keyboard navigation or focus restoration.

| Building block          | Class or component                                                                                       | Use for                                                                                                                  | Avoid for                                                                |
| ----------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Icon button             | `.icon-button`                                                                                           | Compact, familiar action or toggle with an accessible name.                                                              | Actions that need a visible verb.                                        |
| Text button             | `.text-button`, `.text-button.quiet`                                                                     | Inline actions such as a row decision.                                                                                   | The main confirmation in a dialog.                                       |
| Secondary button        | `.secondary-button`                                                                                      | Bordered alternate action, such as Cancel.                                                                               | Every action in a dense list.                                            |
| Primary button          | `.primary-button`                                                                                        | Main action or confirmation, with a paper fill and a specific verb.                                                      | Default tool toggles or a row of equal options.                          |
| Field                   | `input`, `textarea`, `.field-label`, `.inspector-field`                                                  | Labelled text entry or an inspector value. Use `.composer` for chat.                                                     | Display-only metadata.                                                   |
| Select menu             | [SelectMenu.tsx](../src/client/components/SelectMenu.tsx), `.select-trigger`                             | Choosing one value from a labelled listbox.                                                                              | A list of commands.                                                      |
| Context menu            | [ContextMenu.tsx](../src/client/components/ContextMenu.tsx), [menu.ts](../src/client/components/menu.ts) | Commands for the target under the pointer or keyboard. Use a keymap action for a shared label and shortcut.              | A value field or a required step hidden behind right-click.              |
| Dialog                  | [Modal.tsx](../src/client/components/Modal.tsx), `.modal-actions`                                        | Focused forms and confirmations. Give it a title and choose initial focus where needed. It restores focus to its opener. | Status updates and ordinary inline edits.                                |
| Toast                   | `.toast-slot`, `.toast` in [App.tsx](../src/client/App.tsx)                                              | Brief feedback in the header centre. Errors stay until dismissed, and a refused edit until the next press.               | Persistent status or errors that belong beside a field.                  |
| Tabs                    | `.workspace-tabs`                                                                                        | Peer work panels as words; the current one is bold and bright, with no underline.                                        | Actions and independent toggles.                                         |
| Panel and section heads | `.panel-header`, `.inspector-section summary`                                                            | A panel title or a collapsible group of related fields.                                                                  | Decorative headings above a label that already names the group.          |
| Rows                    | `.media-row`, `.review-row`, `.file-row`                                                                 | Repeated items. Review actions appear on hover or focus within.                                                          | A stack of cards or a row whose only action is inaccessible by keyboard. |
| Empty state             | [EmptyState.tsx](../src/client/components/EmptyState.tsx), `.small-empty`                                | First-run project actions, or compact in-panel guidance when there is a next step.                                       | A placeholder for every empty list.                                      |
| Timecode                | [TimecodeText.tsx](../src/client/components/TimecodeText.tsx), `.mono`                                   | A frame time with quiet zeros.                                                                                           | Counts and other values that are not timecodes.                          |
| Tooltip                 | [ToolButtons.tsx](../src/client/edit/ToolButtons.tsx), native `title`                                    | Tool name and shortcut, or supplementary detail such as an untruncated path. Give the trigger its own accessible name.   | Essential instructions available only on hover.                          |
| Scrollbar               | Shared scrollbar rules in `styles.css`                                                                   | Use the 8px scrollbar, transparent track, and neutral thumb tokens.                                                      | A separate scroll treatment for one panel.                               |

Define the states below before shipping a control. Mark states that do not apply.

| State             | What to define                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rest              | Readable label, quiet default, and the normal action.                                                                                                                           |
| Hover             | Reveal secondary actions on approach and on focus within. Shared controls fade a `--overlay-hover` pseudo-element, a 7% white layer, through opacity.                           |
| Press             | Reuse the shared button treatment. It scales to `--press-scale` at 0.96 while pressed.                                                                                          |
| Focus-visible     | Use the paper `--focus-ring-color`, `--focus-ring-width` 2px, and `--focus-ring-offset` 1px. Keep it visible inside scroll areas. Fields can show the outline on their wrapper. |
| Selected or armed | Show the state immediately with paper, a static active backing, or a filled icon as appropriate. Expose the state to assistive technology.                                      |
| Editing           | Show what will change and how to commit or cancel. Scope input shortcuts to the field or dialog.                                                                                |
| Disabled          | Prevent activation and show the disabled state. Explain a blocker where the next action depends on it.                                                                          |
| Busy              | Use a static mark, progress text or elapsed time, and a stop action when available.                                                                                             |
| Error             | Show a readable error beside its source, with a way to act or dismiss it.                                                                                                       |
| Empty             | Give a useful next step when one exists. Leave an obvious empty list quiet.                                                                                                     |

## Copy and performance

Use plain words and sentence case. Say what happened and what to do next. Errors name the thing that failed and the fix, with the raw message available on demand.
Skip eyebrows, subheads that repeat a heading, helper text that repeats a label, and empty states that explain the obvious.
Use mono for numbers and shortcuts. Keep em dashes and emojis out of UI copy.

Follow the [keyboard rules](keyboard.md) for focus, menus, and shortcuts.
Keep streaming updates scoped to the changed content and keep layout reads and writes out of the streaming and scrubbing paths.
Avoid perpetual motion and continuously repainting effects. Use the relevant [performance gates](performance.md) before and after the change, with the same project, viewport, and action.

## Before you open a UI PR

- [ ] All fixed design values come from tokens.
- [ ] Applicable states are defined and reachable, with visible keyboard focus.
- [ ] Reduced motion removes movement.
- [ ] Contrast is measured for any new foreground and background pair.
- [ ] Before and after screenshots use the same viewport and scenario.
- [ ] The relevant performance gate ran for changes to the timeline, viewer, or a hot list.
