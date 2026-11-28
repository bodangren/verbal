# Plan: Export Audio Format

**Status:** COMPLETE (2026-11-28)
**Created:** 2026-11-28
**Spec:** [spec.md](./spec.md)

## Phase 1: One audio format for every export step

- [x] Task: Red: a real-FFmpeg test of stereo speech, a silent step and stereo speech (R3) 8e3c169
    Evidence: `packages/compose/src/step-audio.integration.test.ts` failed before the fix (`step-1.mp4: expected 1 to be 2`).
- [x] Task: Green: stereo 48 kHz in every step builder (R1) 8e3c169
- [x] Task: The join checks each step's audio format (R2) 8e3c169
    Evidence: `describeStepAudioMismatch` (`packages/compose/src/assemble.ts`); test "stops before the join when a step has another audio format".
- [x] Task: Gates: `npm run check`, `npm run e2e`, UX gate 8e3c169
    Evidence: check exit 0 (1,899 tests), e2e PASS, UX gate PASS; logs `~/.cache/verbal-gate-out/audio-*.log`.
- [x] Task: Sol acceptance 9a54a33
    Evidence: round 1 REJECT (AUD-01 Major: the check demanded AAC, so WebM/Opus exports failed), fixed in 9a54a33; round 2 ACCEPT WITH FIXES. Real-media probes PASS: mono and 5.1 AAC at 44.1 kHz, WebM Opus; 242 tests. AUD-02 (Minor: Opus timestamp warnings at WebM segment joins, audio intact) is tech debt.
- [x] Task: Export the YouTube recut again and hand it to the PM
    Evidence: `~/.cache/verbal-e2e-media/verbal-youtube-recut-redesign-2026-11-28-v2.mp4` (AAC 48 kHz stereo, 3,745 frames = plan, -16.6 LUFS). Stuck-pattern repeats in the first minute: 1,585 in v1, 8 in v2 (the gap silence). Sent to the PM to replace the Drive file (2026-11-28).
    - [x] Drive file replaced and Daniel's Task noted: same link https://drive.google.com/file/d/18cg_dfIfx2dpxwYXQXvGAqm31AXC_3CT/view now holds v2 (16,970,973 bytes); the Task starts with "Audio fixed (v2)" (PM, 2026-11-28).
