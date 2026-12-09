# Local transcription

Cutroom uses a locally installed `whisper-cli` and a complete Whisper model. It does not install a runtime or download a model while transcribing.

The runtime is discovered from `HYPERFRAMES_WHISPER_PATH`, `PATH`, or the existing HyperFrames Whisper cache. Models are discovered in the HyperFrames cache selected by `HYPERFRAMES_CACHE_DIR`. Incomplete downloads are ignored.

Select a video or audio element in the Script panel and choose **Transcribe locally**. Select another clip to create another transcript. A multilingual recording requires an installed multilingual model.

**Import transcript** also takes an SRT or WebVTT file. Its cue times are seconds into the selected media, and each cue's words share its time in proportion to their length. Captions from an imported file keep its cues as lines and their end times. Files are read strictly: a malformed time, a cue that ends before it starts, a missing `WEBVTT` header, or a file over 2 MB or 20,000 cues is refused with the line at fault.

You can also import normalized JSON word timings:

```json
[
  { "id": "word-1", "text": "Make", "start": 0.1, "end": 0.4 },
  { "id": "word-2", "text": "room", "start": 0.5, "end": 0.9 }
]
```

Times are seconds in the original media. IDs must be unique, words must be ordered, and each end must follow its start. The imported transcript must match the selected source element. A clip's existing transcript is retained to preserve its cut history.

Word timings can overlap. If a cut would remove audio from a word you are keeping, Script and `transcript_edit` name that word and leave the edit unapplied. Select the overlapping words together to cut them. Restore them together if another cut still removes part of the word you want back.

A cut leaves the clip in pieces, one for each kept stretch. The clip's fade in stays on its first piece and its fade out on its last, as a razor leaves them, so the speech never dips at a cut. Script treats the pieces as one clip, so a later cut or restore needs them to match. If you change one piece on its own, such as its volume or grade, Script and `transcript_edit` say so and leave the edit unapplied. Give every piece the same settings, or undo that change, then edit the script.
