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
- [x] Task: Import and transcribe (claude haiku, with the remaining tasks)
    - [x] Import into a test project; transcribe locally (whisper or Typhoon, by the spoken language); record the engine and the word count.
      Evidence: local whisper-small, detected `tl` (Tagalog), 822 words, about 120 s.

- [x] Task: Recut it shorter
    - [x] Cleanup removal (fillers, stutters, repeats) plus content cuts to a shorter target; record the before and after durations and the edits as operations.
      Evidence: source 496.10 s → compiled sequence 118.84 s through six operations (cleanup cut of 2 repetitions — no fillers or stutters found; one content cut keeping 11 story ranges; two 0.5 s gaps at scene changes; a dead-air tail cut; a 5 s lead-in trim); GET after the last edit returned revision 6. Editorial note: the recut keeps the speaker's personal update and removes her account of the legal case.

- [x] Task: Redesign with motion graphics
    - [x] Storyboard with the card-1 motion graphics: title and brand cards, slides over the footage, a generated or uploaded image scene where it fits.
      Evidence: 13 scenes: 2 brand cards, 5 motion slides (3 full-frame, 2 speaker-inset, incl. a 3-bullet list), 1 image card, 4 talk scenes; English paraphrase of Tagalog speech.

- [x] Task: Export and hand it to the PM
    - [x] Export through the app; check streams and the planned duration within one frame.
      Evidence: `/home/daniebo/.cache/verbal-e2e-media/verbal-youtube-recut-redesign-2026-11-28.mp4`, 124.833 s (2:05), H.264 1280x720 30 fps, 3,745 frames = plan; AAC 124.854 s. Stills in `recut-stills/`. No code changed in this card; the server ran outside heavy-run and is stopped.
    - [x] Send the PM the file path for the Drive upload and Daniel's Task (sent 2026-11-28).
    - [x] Drive link on Daniel's Task: https://drive.google.com/file/d/18cg_dfIfx2dpxwYXQXvGAqm31AXC_3CT/view, Task "Watch (internal test only): Verbal YouTube recut and redesign (2026-11-28)" with the internal-only note (PM, 2026-11-28).
