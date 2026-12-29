# Native agents

Install and sign in to Codex or Claude Code before using chat. Cutroom runs the provider you have installed, with its own configuration and approvals.

| Provider    | Connection                                      | Project permissions                               |
| ----------- | ----------------------------------------------- | ------------------------------------------------- |
| Codex       | `codex app-server` over stdio                   | Workspace writes, with native approval requests   |
| Claude Code | Agent SDK and the installed `claude` executable | Default permission mode and native tool approvals |

Cutroom adds a local `cutroom_studio` MCP connection for the running workspace. It does not change global agent settings or copy credentials.

## Skills and models

Ask for an edit in your own words. The agent loads relevant installed HyperFrames skills on its own. To pick one yourself, type `$` in the composer. When two installed skills share a name, the picker shows both paths and remembers the one you choose. A name typed without choosing uses the first enabled match.

The model control beside Send lists each installed provider's models. **Default** uses the provider's default model. Where a model offers reasoning efforts, choose one under **Effort**, or **Auto** to use the provider's setting. Changing model or effort within a provider keeps the chat. If the new model lacks the previous effort, Cutroom returns to Auto.

With the model control focused, press ↑, ↓, Enter or Space to open the menu on the current model. Use ↑ and ↓ to browse models. Tab moves to Effort, where any arrow key moves between choices. Press Enter or Space to choose, or Escape to close the menu.

Choosing a model from another provider opens a new chat. Cutroom remembers your last choice for each provider in the project and starts new chats with it. The model control locks while a chat is opening or working, and text you typed stays in the composer.

Each project has its own chats. Select the chat title to switch, rename or delete a chat. The list marks chats that are working or waiting for you, and you can switch away while a run continues. Stop a working chat before deleting it. Deleting removes Cutroom's history for the chat; the provider keeps its own session. The **New chat** button opens a new chat and shows up to five recent ones. Cutroom reopens the last chat you used in each project.

Use **Refresh agents** at the bottom of the chat list after installing a skill or signing in. When the chosen agent is not installed, the chat says why and offers **Refresh agents**, and the message box stays off until you refresh or pick another agent from the model menu. The chat must be idle to refresh or change the model or effort.

## Local context

Use the paperclip to attach up to 30 files per message. Select an image thumbnail to inspect it before sending. Escape returns to the thumbnail. The × removes the attachment from the draft and leaves the file on disk.

Each message includes the project name and path, playhead, open composition and revision, selected clips (id, name, kind, start and end in seconds), In and Out marks as `range` when either is set, and a digest of review notes. Attached file paths follow. Files from outside the project are copied into `.cutroom/attachments/` first.

When a native agent starts a turn, Cutroom fills any remaining attachment slots with images from newly submitted review notes. Queued follow-ups pick up changes to those notes and skip withdrawn notes and missing screenshots. **Resume queue** checks the screenshots again. Older releases saved review screenshots as ordinary attachments. If you changed review notes after queuing a message in an older release, remove that follow-up and queue it again.

Cutroom captures the selection when you send or queue a message. If the clip details exceed the context limit, the message includes the count and every selected ID. If the IDs alone are too long, `selectedElementIdsFile` points to a JSON array of IDs under the project's `.cutroom/attachments/`. Identical lists share one file. Use the revision in the message to check for later edits before acting on a selection.

To read the first selected clip mid-turn, run `hyperframes preview --context --json --context-fields selection --port 4317` from the project folder. The folder tells Cutroom which video you’re editing, even when project names match. Replace `4317` if you changed Cutroom’s port.

When you select a gap, a cut, a transition, a scene interval or keyframes, `editor.selectedTarget` identifies what you picked. Gaps and scenes use timeline frames from `fromFrame` up to but excluding `toFrame`. Cuts identify the clips and the trim mode. A transition lists the exact cuts to change with `linked: false`, so a separate sound fade stays intact. Keyframes use `clipFrames` grouped by property, counted from the start of the clip.

For titles that stay editable on the timeline, see [Animated titles](mcp.md#animated-titles). Ask for [versions](mcp.md#versions) to compare alternatives on one clip.

Chat history is kept in Cutroom's data folder, and resumed chats reuse the provider's session. Unsent text and attachments are saved in browser storage for each project. Closing another window on the same project leaves your draft alone unless you edited it there too.

If a run needs approval or an answer, the chat shows the request. Stopping a run cancels its pending questions. Closing the window leaves a run going, and the chat shows where it is when you reopen it. A run that needs an answer waits for you.

## Transcript

The tool calls between two replies fold into one line, such as "Read 6 files, ran 3 commands, 2 more". Select it to see every call, and select a call to see its output. A call that failed, or one that changed the project, always keeps its own row. Hover a code block to **Copy code**.

Messages show the files they carried, including review frames. Select an image to see it large; Escape returns to the thumbnail.

## Approvals and changed clips

Cutroom's reads and review bookkeeping run without asking. Edits, withdrawals and exports ask; [MCP approvals](mcp.md#approvals) lists every tool. Your native ask rules still apply.

A timeline approval lists each command in plain words, such as "Move Call to action to 00:00:24:00". Other approvals ask a short question, such as "Run this command?", with the command in full. **Details** shows the exact request. On an edit approval, choose **Always allow Cutroom edits** to allow Cutroom's own edit tools for this project. Shell commands and other MCP servers keep their own permissions, and project creation and import still ask. The Agent panel shows the saved choice with **Revoke**, which also stops any active run.

The loudness tool can measure or edit audio. **Measure** reads the mix or a saved export. **Normalize** and **Even out** change clip gains.

Cutroom only lets agents edit composition HTML, CSS, JavaScript, TypeScript, SVG and JSON. Hidden paths, agent instructions and tooling configuration are refused even after an approval; edit those outside Cutroom.

Expand **Review → Agent edits** to see marks on the timeline ruler and the strip below the viewer. Collapse the list or switch panels to hide the marks and keep the edits. A thin grey line on the ruler marks each unbroken run of clips an agent changed. A ripple delete leaves a dot where the cut closed. Select the dot to jump there and keep your clip selection. Nearby cuts share a dot when zoomed out. Select it to jump to the first cut in the group. Hover a cut mark for the edit's label and, for a range delete or Script cut, how much it removed and which words, such as `Cut every pause · 0.4 s · "um,"`. Even with the list closed, `Alt+'` and `Alt+;` jump to the next or previous change and briefly highlight it on the ruler.

Agent edits take effect immediately. In Review, expand **Agent edits** to jump to a change or undo it. **Clear mark** removes its highlight and **Clear all marks** removes highlights across the project. Both keep the edits, Undo history and note statuses. Accepting a completed review note also clears the marks of edits made for that note.

## Review queue

Sending a message sends the new review notes with it. Unfinished notes stay in context on later messages, with their frames, replies and status.

**Send now** in chat sends your draft with the notes; with an empty composer it sends "Work through my review notes." **Use N notes in chat** in Review focuses the composer. You can ask the agent to withdraw or replace a note, or answer a question it left on one. Unfinished claims return to the queue when a run ends. See the [review tools](mcp.md#review-queue).

While the agent runs, its status and elapsed time sit above the composer. **Queue follow-up** saves your message for that chat; follow-ups run in order after the current turn, each with the current review queue. Remove one with the cross beside it. If you stop the agent, Cutroom's server stops, or a turn fails, pending follow-ups wait until you choose **Resume queue**. Check any partial edits before resuming an interrupted one.

Cutroom runs one chat at a time per project. Sending from a second chat while another works returns an error. Review actions by Cutroom's agent are credited to the running message; any other MCP client is recorded as an outside agent.

Hover a Review row to move it up or down, or withdraw it. The order and withdrawal reason survive restarts.

## Shared chats

Select the chat title, then **Link a T3 Code thread** to continue a chat you started there. Cutroom lists threads for the project folder and also accepts a bare thread ID. Use **Find a thread** to search titles or **Show 20 more** to browse. T3 Code runs the agent with its own settings, so answer questions, approve tool calls and stop runs there.

While the chat is open, Cutroom mirrors the thread's recent messages and status. It sends your message with the project, the video context and a digest of unfinished review notes; attachments and note frames go as local file paths. A busy thread queues the message for its next turn.

**Continue a session** in the chat list picks up a Codex or Claude Code terminal chat for this project. To branch instead, choose **Branch** on the session or press B on its row; the branch gets a copy of the context and leaves the original alone. Cutroom shows the latest 200 messages and tool rows. Turns you run in Cutroom use its approval rules.

Codex refuses to continue a chat another app has open for writing; close it there or choose **Branch**. Claude Code allows it, so Cutroom refuses to send if the chat changed elsewhere in the last two minutes. Wait, or choose **Branch** beside the error, which opens the branch with your draft ready.
