# Local transcription

Cutroom uses a locally installed `whisper-cli` and a complete Whisper model. It does not install a runtime or download a model while transcribing.

The runtime is discovered from `HYPERFRAMES_WHISPER_PATH`, `PATH`, or the existing HyperFrames Whisper cache. Models are discovered in the HyperFrames cache selected by `HYPERFRAMES_CACHE_DIR`. Incomplete downloads are ignored.

In the Script panel, pick a file from the **Footage** menu and click **Transcribe locally**. A file has one script per timeline, so transcribing or importing it again replaces its words. A multilingual recording needs a multilingual model.

For video recordings and M4A files, Cutroom uses the audio track the editor plays. It puts words on the recording’s clock, including any delay before the microphone started and gaps during recording. For example, if the mic starts at 1 second and a word follows 0.2 seconds later, the word starts at 1.2 seconds in the source.

If Whisper gives a word no duration or ends it before it starts, Script saves the other words and shows how many it skipped and where to listen first. If no word has usable times, the previous script stays in place.

Opening Script never starts a search. For a partial transcript, choose **Find missing words** beside Footage to check the recording for gaps of at least a quarter of a second with sound. These can be speech, room noise or other sounds. With a local model, it transcribes those stretches at low priority. On macOS and Linux the search pauses during playback. Cutroom skips words with invalid times. It adds a word if its middle falls inside a gap and trims its edges to fit. A word that crosses the edge and matches one of the neighbouring words is skipped. A repeat entirely inside the gap stays. Words outside the edit appear when **Show cut words** is on.

You can keep editing or choose **Cancel**. The new words arrive in one undo step. The existing words, timeline, source files and captions stay as they were. If newly found words play in the edit, the captions may need updating. Cutroom remembers completed and cancelled searches across Undo and restarts, even when it found no usable words.

Without a local model, expand **Audio without words** to see the source times. Choose **Find missing words** again after setting up Whisper, or dismiss the notice to skip the search until the recording or transcript changes.

**Import transcript**, or **Replace transcript** beside the Footage menu once the file has words, also takes an SRT or WebVTT file. Its cue times are seconds into the selected media, and each cue's words share its time in proportion to their length. Captions from an imported file keep its cues as lines and their end times. A malformed time, a cue that ends before it starts, a missing `WEBVTT` header, or a file over 2 MB or 20,000 cues is refused, naming the line at fault.

**Import transcript** accepts a WhisperX JSON result for the selected source file. Cutroom uses the timed words in `word_segments`, falling back to `segments[].words` when the list is empty or absent. It reports words without usable timestamps and leaves the current script intact if no timed words remain. It also accepts a JSON list of `{ "w": "Make", "s": 0.1, "e": 0.4 }` entries. For either format, use the full recording so that cut words are available to restore.

To keep your own word IDs, use this format

```json
[
  { "id": "word-1", "text": "Make", "start": 0.1, "end": 0.4 },
  { "id": "word-2", "text": "room", "start": 0.5, "end": 0.9 }
]
```

Times are seconds in the original media. IDs must be unique, words must be ordered, and each end must follow its start. A clip in the timeline must play the file, by any path to it.

Word timings can overlap. If a cut would remove audio from a word you are keeping, Script and `transcript_edit` name that word and leave the edit unapplied. Select the overlapping words together to cut them. Restore them together if another cut still removes part of the word you want back.

Script reads what the timeline plays, so a razor, trim or ripple delete on the timeline shows in Script, and Restore brings those words back. See [Script](editing.md#script) for what a cut moves and what is refused.
