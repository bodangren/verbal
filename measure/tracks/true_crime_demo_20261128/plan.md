# Plan: True Crime Demo and Story Templates

**Status:** COMPLETE (2026-11-28)
**Created:** 2026-11-28
**Spec:** [spec.md](./spec.md)

## Phase 1: Story templates and the demo

- [x] Task: Shared look and the template contract (orchestrator)
    Evidence: `tools/remotion/src/crime-theme.tsx` (palette, `unit`, `progress`, `StoryBackground`, `Stamp`).
- [x] Task: Templates A: `crime-title`, `stat-counter`, `case-file`, `timeline` (claude haiku)
    Evidence: `tools/remotion/src/crime-a.tsx`, `crime-a-logic.mjs` (52 tests); renders checked at 4, 6 and 12 s.
- [x] Task: Templates B: `evidence-board`, `redacted-document`, `map-pin`, `typewriter-letter` (hy4 flash free) 6aedb8e
    Evidence: `tools/remotion/src/crime-b.tsx`, `crime-b-logic.mjs` (17 tests); a drawn exhibit per evidence card; letter type sized to its content.
- [x] Task: Script and narration in Daniel's voice (orchestrator)
    Evidence: `~/.cache/verbal-crime/script.txt` (fictional case), `narration.mp3` (MiniMax speech-2.8-hd, Daniel's English clone, 127.9 s).
- [x] Task: CCTV b-roll source and the import (orchestrator)
    Evidence: `~/.cache/verbal-crime/broll.py` → `halloway-source.mp4` (night pier, lamp, a red-umbrella figure timed to the words, timestamp and REC; narration at -16.0 LUFS). Imported into `~/.cache/verbal-crime/project3`; local whisper-small, 225 words in 22 s; storyboard of 12 scenes saved through the API.
- [x] Task: Register the templates; `npm run check`; Opus look review of the stills f45bf78
    Evidence: registered in `tools/remotion/src/Root.tsx` (6aedb8e). Opus: ACCEPT WITH FIXES, TC-01 to TC-15 (6 Major); all fixed in f45bf78 (templates) and `broll.py` (TC-15).
- [x] Task: Storyboard, export and hand the video to the PM
    Evidence: `~/.cache/verbal-e2e-media/verbal-true-crime-demo-2026-11-28.mp4` (134.5 s, 4,035 frames = plan, AAC 48 kHz stereo, -15.8 LUFS, no stuck audio pattern); 12 scenes anchored to the narration; stills in `~/.cache/verbal-e2e-media/halloway-stills/`. Sent to the PM (2026-11-28).
    - [x] Drive link on Daniel's Task: https://drive.google.com/file/d/1ahmwVq232kWYU1o0ZkPk31FE2N0K3wxQ/view (PM, 2026-11-28).

## Phase 2: Review fixes and v2 (Daniel, 2026-11-28: timing, flat audio; MiniMax score approved)

- [x] Task: Word cues for slide items (`cueWordId` → `cueSeconds`) a0c68ae
    Evidence: `apps/web/server/prop-cues.ts` + tests; export test "gives a slide item the time of its cue word inside the scene".
- [x] Task: Opus findings TC-01 to TC-14 and cue-timed reveals in the eight templates (claude haiku: crime-a; hy4 flash free: crime-b) f45bf78
    Evidence: `npm run check` exit 0 (2,043 tests); fonts bundled under `tools/remotion/public/fonts/` (OFL).
- [x] Task: Narration v2, score and b-roll v2 (orchestrator)
    Evidence: `~/.cache/verbal-crime/narrate.py` (per-paragraph emotion, breaths; 126.1 s); MiniMax music refused (HTTP 410: not available to new users; nothing charged), so `music/score_local.py` synthesizes a D-minor score with hits on the cue words, ducked under the voice (pauses about -33 dBFS); `broll.py` v2 figure (TC-15). Source in `project5`, 224 words; storyboard v2 with 22 word cues.
- [x] Task: Export v2, check it, and hand it to the PM
    Evidence: `~/.cache/verbal-e2e-media/verbal-true-crime-demo-2026-11-28-v2.mp4` (133.6 s, 4,008 frames = plan, AAC 48 kHz stereo, -15.3 LUFS); frames before and on five cue words show each item landing on its word (`halloway-v2-stills/`). Exported on a short-lived server inside heavy-run. Sent to the PM (2026-11-28).
    - [x] Drive file replaced and Daniel's Task noted: same link https://drive.google.com/file/d/1ahmwVq232kWYU1o0ZkPk31FE2N0K3wxQ/view holds v2 (42,951,005 bytes); the Task starts with "v2: graphics land on the spoken words; score added; voice direction" (PM, 2026-11-28).

