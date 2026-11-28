# Product Definition: Verbal

> Rewritten 2026-11-28 (track `range_sequence_20261128`, S7). The earlier text described the retired GTK4 + GStreamer + Go application.

## Vision
Verbal turns a talking-head recording into a finished video. A creator writes a script, reads it to camera, and edits the result by editing words. All media work runs on the creator's own machine.

## Target Audience
- **Scripted Thai and English creators (main user, Daniel 2026-11-28).** They write a script, read it to camera from a teleprompter, and retake the beats that went wrong.
- **Teachers and presenters** who make short lessons and explainers from one recording.
- **Creators who keep their media private.** Media never leaves the machine. Only transcription and generated assets can use a cloud service, and only when the creator chooses one.

## Product Shape
- A local web application: a Node server on `localhost` and a React interface in the browser (vinext, Pages Router). Linux is the main platform; Wayland and X11 both work.
- FFmpeg and ffprobe do all media work, as subprocesses with argument arrays.
- One project is one folder. Its `project.db` (SQLite) holds the sources, the transcript versions, the edit sequence and its operation log. Media files sit under `assets/sources/`, named by their content hash.

## The Edit Model
- **An edit is an ordered sequence of source time ranges.** The sequence holds clips (kept ranges of the source), gaps (inserted silence) and removed ranges (the marker a cut leaves in place).
- **Every edit is one operation** in the project's log: cut, restore, move, insert silence, mark a paragraph, undo, redo. The server applies each operation in one transaction, so a crash, a reload or a second window never loses or reorders an edit. Undo and redo survive a reload.
- **The transcript is a view of the sequence.** Removed words stay visible, struck through, where they were cut. A restore puts them back exactly where they were.
- **Sources are immutable.** New media is a new source. Transcribing again adds a new transcript version and keeps every cut.
- **Export plays exactly the revision on screen.** Export compiles the sequence revision to FFmpeg; an edit during an export does not change that export.

## Key Features
1. **Script and teleprompter studio:** a script card, a full-screen recording studio with a top-centre prompter, and take review that marks each beat good, bungled, skipped or improvised, with a reread of only the bad beats.
2. **Local transcription:** Typhoon ASR for Thai and whisper for other languages, both on the machine; a cloud service only when the creator selects it, with audio only.
3. **Text-driven editing:** select words to cut, restore, move or follow with silence; split paragraphs; named Undo and Redo; every edit saved the moment the server accepts it.
4. **Cleanup:** filler words, stutters and repetitions found from the transcript and removed as one edit.
5. **Search:** phrase search across words, including Thai written without spaces.
6. **Export:** plain cuts with codec presets, and storyboards with motion slides, brand cards and generated images or video, all placed on the same sequence.
7. **Project browser:** folders with their projects, word counts and lengths; older or damaged projects are marked and never changed.

## Success Metrics
- **Fidelity:** the exported duration equals the sequence duration within one frame, and the order of every range is the order on screen.
- **Safety:** no acknowledged edit is lost after a crash, and a source file is never overwritten.
- **Responsiveness:** an edit on a 30-minute transcript returns its new view in 100 ms or less at the median.
- **Thai first:** every token rule, search rule and test covers Thai and English.
- **Accessibility:** keyboard-only editing with one tab stop for the transcript, live announcements of saved and failed edits, and AA contrast.

## Editing Operations
| Action | Behavior |
| --- | --- |
| Cut words | The words' source range becomes a removed range in place |
| Restore words | The removed range becomes a clip again, exactly where it was |
| Move words | The selected ranges move to a new point in the sequence |
| Insert silence | Adds a gap after a word |
| Split paragraph | Marks a paragraph start; changes no media |
| Undo / Redo | Reverse or apply again the newest edit; names the edit |
