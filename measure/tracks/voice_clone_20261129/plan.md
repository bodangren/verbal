# Plan: Voice Clone Preview and Punch-In

**Status:** QUEUED (starts after `script_first_20261128`)
**Created:** 2026-11-29
**Spec:** [spec.md](./spec.md)
**Check command:** inner loop `npx vitest run --changed HEAD~1` (or `--since-last-run`); every phase ends with the full `npm run check` through the heavy lock; the UX gate and `npm run e2e` at V3 and V4 (orchestrator).

---

## Worker rules (every task)

The worker and model rules of `script_first_20261128/plan.md` apply. In addition:
- No live MiniMax call from a worker. Tests use the fake speech provider.
- Before each dispatch, the orchestrator lists the direct callers and affected tests and adds them to the task's file list.

---

## Phase V0: Spec review

- [ ] Task: Independent spec review, fix every finding (Sol)
    - [ ] Sol reviews `spec.md` and this plan against the code and the finished Script-First contracts (report-only); the orchestrator fixes each finding and records the rounds in `spec-review.md`.

## Phase V1: A speech provider with cost and cache
_Story ref: spec.md#story-v1-a-speech-provider-with-cost-and-cache_

- [ ] Task: `SpeechProvider` contract, fake provider and MiniMax provider in `packages/ai`
- [ ] Task: Cache by content hash and the cost preview with confirmation
- [ ] Task: Measure - User Manual Verification 'Phase V1' (Protocol in workflow.md)

## Phase V2: Preview the planned video before recording
_Story ref: spec.md#story-v2-preview-the-planned-video-before-recording_

- [ ] Task: Beat-anchored scenes and cues, resolved against the preview source or the draft (D4)
- [ ] Task: The preview source job: per-beat generation, join, loudness, transcript from word timings (D5)
- [ ] Task: The animatic: camera placeholder for `talk` scenes, preview label, export with the preview card (D6)
- [ ] Task: Measure - User Manual Verification 'Phase V2' (Protocol in workflow.md)

## Phase V3: Punch in a word or phrase
_Story ref: spec.md#story-v3-punch-in-a-word-or-phrase_

- [ ] Task: The `punchIn` operation and the `generated` item in `packages/sequence`, with history and projection (D7, D8)
- [ ] Task: Sound match job (D10) and the export compile of generated items with the automatic cover (D9)
- [ ] Task: The punch-in panel in the Edit view (Hear, Insert, limit, cost) and "Fix with my voice" on review cards (D11)
- [ ] Task: Measure - User Manual Verification 'Phase V3' (Protocol in workflow.md)

## Phase V4: Live check and walkthrough

- [ ] Task: e2e: Thai and English, storyboard → animatic → recording → one punch-in → export (fake provider)
- [ ] Task: One live smoke test per language after Daniel approves the cost; videos checked with the `verbal-video` skill
- [ ] Task: Update the `verbal-video` skill with the preview and punch-in recipe
- [ ] Task: Measure - User Manual Verification 'Phase V4' (Protocol in workflow.md)
