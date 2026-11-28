# Plan: Export Audio Format

**Status:** IN PROGRESS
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
- [~] Task: Sol acceptance
- [ ] Task: Export the YouTube recut again and hand it to the PM
