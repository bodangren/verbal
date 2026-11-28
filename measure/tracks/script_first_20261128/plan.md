# Plan: Script-First Recording

**Status:** IN PROGRESS
**Created:** 2026-11-28
**Spec:** [spec.md](./spec.md)
**Check command:** targeted `npx vitest run <files>` per task; then `npm run check`, the UX gate and `npm run e2e` through the heavy lock (orchestrator).
**Graph:** `graph.db` is missing, so the plan has no blast-radius lines. Each task names its files from the flow map and `grep` on 2026-11-28.

---

## Worker rules (every task)

- Red first: write the failing test, run it, see it fail for the stated reason, then fix.
- Run only the targeted `npx vitest run <files>` through the heavy lock:
  `HEAVY_PRIORITY=p2 HEAVY_MIN_AVAIL_MB=1500 bash /home/daniebo/Desktop/advantage-pr/scripts/jobs/heavy-run.sh -c '<command>'`.
  The orchestrator runs `npm run check`, the UX gate and `npm run e2e`.
- A demo or test server is not a heavy job: start it outside heavy-run and stop it when the run ends (PM, 2026-11-28).
- Set `TMPDIR=/home/daniebo/.cache/verbal-tmp` for every command.
- Touch only the files that the task names. A task that needs another file stops and reports. No commits. No edits under `measure/`. No `git stash` or other working-tree git commands.
- No test file under `apps/web/pages/` (`pages-hygiene.test.ts` guards this).
- TypeScript `strict`, ESM, argv arrays for subprocesses, no `shell: true`. No new dependency.
- Never run `opencode` or `openchamber`. No paid speech or LLM calls.
- Improve the UI, UX or behavior of every file you touch (Daniel's rule).
- Write prose (comments, errors, copy) in short active sentences.

## Model rules (Daniel, 2026-11-28)

- Workers use only the approved models: claude haiku, codex luna, opencode-go hy4 flash free, opencode-go muse spark contributor, opencode-go mimo 2.6 flash, DeepSeek flash models, and `volcengine-agent-plan/glm-5.3-flash`.
- No model takes more than about 25% of worker tokens. muse spark contributor starts this track over its share from the last track, so it gets small tasks only.
- Check `ra-quota status` before each dispatch; start no work on a route that shows WAIT. On 2026-11-28 `ark-agent` and `opencode-go` are WAIT.
- Acceptance: Sol (`openai/gpt-6.2-sol`) for the store, the server and the pipeline; Opus (`claude-agent/opus`) for the Studio and the cards; `volcengine-agent-plan/glm-5.4` when its route is GO.

---

## Phase S0: Spec review

- [~] Task: Independent spec review, fix every finding (Sol)
    - [ ] Sol reviews `spec.md` against the code (report-only); the orchestrator fixes each finding and records the rounds in `spec-review.md`.

## Phase S1: Align Thai and English scripts correctly
_Story ref: spec.md#story-s1-align-thai-and-english-scripts-correctly_

- [ ] Task: Thai-aware tokens (D3)
    - [ ] Files: `packages/takes/src/tokens.ts` (new), `packages/takes/src/tokens.test.ts` (new), `packages/takes/src/align.ts`, `packages/takes/src/align.test.ts`.
    - [ ] `tokenize(text, language)` with `Intl.Segmenter`; the `ๆ` repeat rule; concatenation matching of consecutive tokens in both directions. English results unchanged.
- [ ] Task: Thai fixtures from the S1 run
    - [ ] Files: `packages/takes/src/fixtures/thai-s1.json` (new: script, the three takes' Typhoon words, the 18 expected statuses), `packages/takes/src/align-thai.test.ts` (new).
    - [ ] 18 of 18 statuses; Take B beat 3 coverage at least 0.95.
- [ ] Task: Number and name check (D6)
    - [ ] Files: `packages/takes/src/numbers.ts` (new), `packages/takes/src/numbers.test.ts` (new), `packages/takes/src/align.ts`.
    - [ ] Thai and English number words and digits; capitalised names; a mismatch marks the attempt `bungled` with a reason.
- [ ] Task: Thai word counts and the prompter jump
    - [ ] Files: `packages/takes/src/beats.ts`, `packages/takes/src/beats.test.ts`, `apps/web/hooks/use-studio.ts` (jump position only).
- [ ] Task: Measure - User Manual Verification 'Phase S1: Align Thai and English scripts correctly' (Protocol in workflow.md)

## Phase S2: Store the spoken language per project
_Story ref: spec.md#story-s2-store-the-spoken-language-per-project_

- [ ] Task: Schema version 3 (language, take markers, card decisions)
    - [ ] Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`.
    - [ ] One migration from version 2 in place; other versions refused as today.
- [ ] Task: The language reaches transcription
    - [ ] Files: `apps/web/server/asr-resolve.ts`, `apps/web/server/asr-resolve.test.ts`, the project route and its test (named by `grep` at dispatch).
- [ ] Task: The language control in the Studio and Ingest
    - [ ] Files: `apps/web/components/StudioOverlay.tsx`, the Ingest view and their tests.
- [ ] Task: Measure - User Manual Verification 'Phase S2: Store the spoken language per project' (Protocol in workflow.md)

## Phase S3: Retry a beat while recording
_Story ref: spec.md#story-s3-retry-a-beat-while-recording_

- [ ] Task: Next and Retry markers in the Studio
    - [ ] Files: `apps/web/hooks/use-studio.ts`, `apps/web/components/StudioOverlay.tsx`, their tests.
    - [ ] Buttons and keys `N` and `R`; the live region; focus stays on Stop.
- [ ] Task: Store the markers with the take
    - [ ] Files: `apps/web/server/take-api.ts`, `apps/web/server/take-store.ts`, `apps/web/lib/api-client.ts`, their tests.
- [ ] Task: Measure - User Manual Verification 'Phase S3: Retry a beat while recording' (Protocol in workflow.md)

## Phase S4: A draft cut appears after Stop
_Story ref: spec.md#story-s4-a-draft-cut-appears-after-stop_

- [ ] Task: Attempts, choice and pauses (pure)
    - [ ] Files: `packages/takes/src/attempts.ts`, `packages/takes/src/choose.ts`, `packages/takes/src/pauses.ts`, `packages/takes/src/draft.ts` (all new) and their tests.
    - [ ] Split by markers (no marker: one attempt of every beat); align each attempt; D5, D6, D7; the two draft `cut` operations of D8.
- [ ] Task: The draft job after Stop
    - [ ] Files: `apps/web/server/draft-job.ts` (new), `apps/web/server/draft-job.test.ts` (new), `apps/web/server/take-api.ts`, `apps/web/hooks/use-studio.ts`.
    - [ ] Normalize → register → transcribe → align → choose → trim → send → open in Edit; one-sentence failure per step.
- [ ] Task: Real Thai and English draft test
    - [ ] Files: `apps/web/server/draft-job.integration.test.ts` (new); fixtures are FFmpeg splices of the S1 Thai takes and of an English local clip.
    - [ ] Retried beat plays only its good attempt; pauses 0.3 s; two Undos; 2-minute recording within 30 s.
- [ ] Task: Measure - User Manual Verification 'Phase S4: A draft cut appears after Stop' (Protocol in workflow.md)

## Phase S5: Review cards for judgment calls
_Story ref: spec.md#story-s5-review-cards-for-judgment-calls_

- [ ] Task: The `swap` operation
    - [ ] Files: `packages/sequence/src/types.ts`, `apply.ts`, `history.ts`, `validate.ts` and their tests; `apps/web/server/sequence-api.ts`.
- [ ] Task: Cards derived from the take and the sequence
    - [ ] Files: `packages/takes/src/cards.ts` (new), `packages/takes/src/cards.test.ts` (new), the card route and decision rows in `apps/web/server/sequence-api.ts`.
- [ ] Task: The card list in the Edit view
    - [ ] Files: `apps/web/components/ReviewCards.tsx` (new), its test, the Edit view.
    - [ ] Keep, Swap, Cut by button and by `K`, `S`, `X`; play each attempt; the empty state.
- [ ] Task: Measure - User Manual Verification 'Phase S5: Review cards for judgment calls' (Protocol in workflow.md)

## Phase S6: Retire the manual take path
_Story ref: spec.md#story-s6-retire-the-manual-take-path_

- [ ] Task: Delete Build Cut, Render Cut, the assembly route and job, and `edl.ts`
- [ ] Task: The paid LLM review adds cards only, behind its cost preview
- [ ] Task: The e2e walkthrough records against a script and counts the actions after Stop (at most 5)
- [ ] Task: Measure - User Manual Verification 'Phase S6: Retire the manual take path' (Protocol in workflow.md)
