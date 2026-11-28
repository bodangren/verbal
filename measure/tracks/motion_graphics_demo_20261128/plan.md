# Plan: Motion Graphics Demo (light card)

**Created:** 2026-11-28
**Source:** Daniel via the PM (Task bjByejBVNm5DQ3M3NHdQRA, 2026-11-28 16:18): "We still need to demo the video motion graphics section correct."
**Result:** a short exported mp4 that shows the motion graphics section: Remotion motion slides composited over footage, as `measure/tech-stack.md` describes ("Remotion emits frames; FFmpeg composites").
**Rules:** light card (no spec, no review gates). Local test material only; the footage is never published and never in company material. Heavy lock for every render. Starts after `range_sequence_20261128` closes.

## Phase 1

- [~] Task: Check the motion graphics path end to end, and build the smallest missing piece (claude haiku, with the next two tasks)
    - [x] Trace one storyboard from slide scene to export: Remotion slide render (`tools/remotion`), composite over the footage slice (`packages/compose`, speaker-inset and full-frame), brand cards, export.
      Evidence (claude haiku, 2026-11-28): brand cards, the Remotion title/bullets slides and the inset composite work. Gaps: (1) `Scene.layer` is not read by the export, so every slide is speaker-inset — building the smallest fix; (2) no image upload route — the demo writes a local PNG in the asset store's format, no generation call; (3) the storyboard export renders 1381 frames for a 1375-frame plan — fidelity defect, being fixed at the root. Footage is mostly Tagalog with some English; local whisper-small with language auto-detect, 97 words.
    - [ ] If a piece needed for an honest demo is not built, build its smallest working version first (with tests), and record what was built.
- [ ] Task: Build the demo project
    - [ ] Real talking-head footage (the first 40 s of the card-2 YouTube video, downloaded to `~/.cache/verbal-e2e-media/`; local test only), transcribed, with three or more motion slides, one uploaded image scene (no paid generation: Daniel's money gate), and an opening and closing brand card, placed on the sequence.
- [ ] Task: Export the demo mp4 and hand it to the PM
    - [ ] Export through the app; check video and audio streams and the planned duration within one frame.
    - [ ] Send the PM the file path for the Drive upload and Daniel's Task.
