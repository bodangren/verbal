# Plan: Motion Graphics Demo (light card)

**Created:** 2026-11-28
**Source:** Daniel via the PM (Task bjByejBVNm5DQ3M3NHdQRA, 2026-11-28 16:18): "We still need to demo the video motion graphics section correct."
**Result:** a short exported mp4 that shows the motion graphics section: Remotion motion slides composited over footage, as `measure/tech-stack.md` describes ("Remotion emits frames; FFmpeg composites").
**Rules:** light card (no spec, no review gates). Local test material only; the footage is never published and never in company material. Heavy lock for every render. Starts after `range_sequence_20261128` closes.

## Phase 1

- [ ] Task: Check the motion graphics path end to end, and build the smallest missing piece
    - [ ] Trace one storyboard from slide scene to export: Remotion slide render (`tools/remotion`), composite over the footage slice (`packages/compose`, speaker-inset and full-frame), brand cards, export.
    - [ ] If a piece needed for an honest demo is not built, build its smallest working version first (with tests), and record what was built.
- [ ] Task: Build the demo project
    - [ ] Real talking-head footage (local test clip), transcribed, with three or more motion slides, one generated or uploaded image scene, and an opening and closing brand card, placed on the sequence.
- [ ] Task: Export the demo mp4 and hand it to the PM
    - [ ] Export through the app; check video and audio streams and the planned duration within one frame.
    - [ ] Send the PM the file path for the Drive upload and Daniel's Task.
