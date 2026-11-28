# Plan: YouTube Recut and Redesign (light card)

**Created:** 2026-11-28
**Source:** Daniel (2026-11-28: "download a short video to test an entire automated workflow after all the current measure work is finished", https://youtu.be/rJ_xapP1JUU) and the PM (Task bjByejBVNm5DQ3M3NHdQRA: "I requested a YouTube video be recut and redesigned").
**Video:** "What I've Been Going Through", Kim Chiu PH, 8:16, 1920x1080.
**Result:** a shorter, redesigned mp4 made by Verbal's automated workflow, using the motion graphics from `motion_graphics_demo_20261128`.
**Rules:** light card (no spec, no review gates). Server rule (PM, 2026-11-28 18:47): start the app server outside heavy-run, run only the heavy steps (transcribe, render, export) inside heavy-run, and stop the server when the run ends. Download with `yt-dlp` into `~/.cache/verbal-e2e-media/`, never into the repository. Local test only: never published, never in company material, never committed. Heavy lock for transcription and renders. Starts after `motion_graphics_demo_20261128`.

## Phase 1

- [x] Task: Download the video 8492811
    - [x] `yt-dlp` to `~/.cache/verbal-e2e-media/` as mp4; record the file, duration and streams.
      Evidence: downloaded during card 1: `/home/daniebo/.cache/verbal-e2e-media/youtube-rJ_xapP1JUU.mp4` (720p or lower). Content: a TV news clip (ABS-CBN), mostly Tagalog with some English.
- [~] Task: Import and transcribe (claude haiku, with the remaining tasks)
    - [ ] Import into a test project; transcribe locally (whisper or Typhoon, by the spoken language); record the engine and the word count.
- [ ] Task: Recut it shorter
    - [ ] Cleanup removal (fillers, stutters, repeats) plus content cuts to a shorter target; record the before and after durations and the edits as operations.
- [ ] Task: Redesign with motion graphics
    - [ ] Storyboard with the card-1 motion graphics: title and brand cards, slides over the footage, a generated or uploaded image scene where it fits.
- [ ] Task: Export and hand it to the PM
    - [ ] Export through the app; check streams and the planned duration within one frame.
    - [ ] Send the PM the file path for the Drive upload and Daniel's Task.
