# Spec: Export Audio Format

**Track:** `export_audio_format_20261128`
**Type:** bug
**Created:** 2026-11-28
**Source:** Daniel, 2026-11-28: "I checked the Verbal Youtube Recut video and all audio is just noise after 0:22."

## Defect

The storyboard export renders each step to its own file, then joins the files with the FFmpeg concat demuxer and stream copy (`buildConcatArgs`, `packages/compose/src/assemble.ts`). Stream copy is valid only when every step has the same audio format. The steps do not:

- Source slices (`buildVideoRangeArgs`, `buildSliceMediaArgs`) keep the source's channels. A YouTube or camera source is stereo.
- Every synthesized silence is mono: brand cards and mute composites (`composite.ts`), a speaker without sound, and a gap-only step (`buildSilenceArgs`).

In the recut, a 0.5 s gap step (mono) follows stereo talk at about 0:20. After that switch, the AAC decoder plays a short repeating pattern for the rest of the video. A reproduction with a stereo 440 Hz tone shows the same break.

## Fix

- **R1.** Every export step writes one audio format: AAC, 48 kHz, stereo (`-ac 2 -ar 48000`), and every synthesized silence is stereo.
- **R2.** Before the join, the storyboard export probes each step file. A step with a different audio format stops the export with a sentence that names the step. A video must never leave the app with broken audio.
- **R3.** A real-FFmpeg test joins stereo speech, a silent step and stereo speech, and checks that the tone after the silent step is the source tone. It fails before the fix.

## Acceptance

- R3 fails before the fix and passes after it. `npm run check`, `npm run e2e` and the UX gate pass.
- The YouTube recut is exported again with the fix. Its audio has no repeating pattern from start to end, and its frames still equal the plan.
- Sol accepts the fix.
