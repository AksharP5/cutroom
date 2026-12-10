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

Times are seconds in the original media. IDs must be unique, words must be ordered, and each end must follow its start. The imported transcript must match the selected source element. A clip that already has a transcript, including a piece a cut split off it, keeps it.

Word timings can overlap. If a cut would remove audio from a word you are keeping, Script and `transcript_edit` name that word and leave the edit unapplied. Select the overlapping words together to cut them. Restore them together if another cut still removes part of the word you want back.

A cut is a ripple range delete of the words' frames on the timeline, as Shift+X does with In and Out over them, and a restore lengthens the piece beside them. Script keeps no list of cut words: it reads what the timeline plays, so a razor, trim or ripple delete made on the timeline shows in Script, and Restore brings those words back too. See [Script](editing.md#script) for what each moves and what is refused.
