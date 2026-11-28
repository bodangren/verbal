# Plan: True Crime Demo and Story Templates

**Status:** IN PROGRESS
**Created:** 2026-11-28
**Spec:** [spec.md](./spec.md)

## Phase 1: Story templates and the demo

- [x] Task: Shared look and the template contract (orchestrator)
    Evidence: `tools/remotion/src/crime-theme.tsx` (palette, `unit`, `progress`, `StoryBackground`, `Stamp`).
- [x] Task: Templates A: `crime-title`, `stat-counter`, `case-file`, `timeline` (claude haiku)
    Evidence: `tools/remotion/src/crime-a.tsx`, `crime-a-logic.mjs` (52 tests); renders checked at 4, 6 and 12 s.
- [~] Task: Templates B: `evidence-board`, `redacted-document`, `map-pin`, `typewriter-letter` (hy4 flash free)
    Evidence so far: `tools/remotion/src/crime-b.tsx`, `crime-b-logic.mjs` (13 tests). Polish running: a picture per evidence card, letter type sized to its content.
- [x] Task: Script and narration in Daniel's voice (orchestrator)
    Evidence: `~/.cache/verbal-crime/script.txt` (fictional case), `narration.mp3` (MiniMax speech-2.8-hd, Daniel's English clone, 127.9 s).
- [x] Task: CCTV b-roll source and the import (orchestrator)
    Evidence: `~/.cache/verbal-crime/broll.py` → `halloway-source.mp4` (night pier, lamp, a red-umbrella figure timed to the words, timestamp and REC; narration at -16.0 LUFS). Imported into `~/.cache/verbal-crime/project3`; local whisper-small, 225 words in 22 s; storyboard of 12 scenes saved through the API.
- [ ] Task: Register the templates; `npm run check`; Opus look review of the stills
- [ ] Task: Storyboard, export and hand the video to the PM
