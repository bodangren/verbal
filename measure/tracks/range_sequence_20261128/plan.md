# Plan: Range Sequence Foundation

**Status:** NOT STARTED
**Created:** 2026-11-28 (revised the same day after spec review round 1)
**Spec:** [spec.md](./spec.md)
**Check command:** targeted `npx vitest run <files>` per task; then `npm run check`, the UX gate and `npm run e2e` through the heavy lock (orchestrator).
**Graph:** `graph.db` is missing, so the plan has no blast-radius lines. Each task names its files from `grep` on 2026-11-28.

---

## Worker rules (every task)

- Red first: write the failing test, run it, see it fail for the stated reason, then fix.
- Run only the targeted `npx vitest run <files>` through the heavy lock:
  `HEAVY_PRIORITY=p2 HEAVY_MIN_AVAIL_MB=1500 bash /home/daniebo/Desktop/advantage-pr/scripts/jobs/heavy-run.sh -c '<command>'`.
  The orchestrator runs `npm run check`, the UX gate and `npm run e2e`.
- Set `TMPDIR=/home/daniebo/.cache/verbal-tmp` for every command.
- Touch only the files that the task names. A task that needs another file stops and reports. No commits. No edits under `measure/`.
- No test file under `apps/web/pages/` (`pages-hygiene.test.ts` guards this).
- TypeScript `strict`, ESM, argv arrays for subprocesses, no `shell: true`. No new dependency: property tests use a seeded random generator in the test file.
- Never run `opencode` or `openchamber`.
- Improve the UI, UX or behavior of every file you touch (Daniel's rule).
- Write prose (comments, errors, copy) in short active sentences.

## Model rules (Daniel, 2026-11-28)

- Workers use only the approved models: claude haiku, codex luna, opencode-go hy4 flash free, opencode-go muse spark contributor, opencode-go mimo 2.6 flash, and DeepSeek flash models. No other DeepSeek model.
- No model takes more than about 25% of worker tokens. The orchestrator records each model's share at the end of each phase.
- Acceptance: Sol (`openai/gpt-6.2-sol`) for the store, the server and export; Opus (`claude-agent/opus`) for the UI.

## Migration window (Daniel, 2026-11-28: switch in S3)

- S3 switches project storage to `project.db`. From S3 to the end of S6, only the e2e walkthrough and the UX gate can fail. The orchestrator records each failure and does not count it against a task.
- `npm run check` (typecheck, lint, unit tests, build) passes at every commit.
- The S3 storage switch lands as one commit. Workers prepare disjoint file groups in parallel. The orchestrator integrates them and runs `npm run check` before the commit.
- A worker whose change breaks a test outside its file list stops and reports the test. The orchestrator adds the file to a task, and records the addition in this plan.
- No other track edits the files of S3 to S6 while the window is open.

---

## Phase S1: Measure the three risks first [checkpoint: 2af444b]
_Story ref: spec.md#story-s1-measure-the-three-risks-first_

Report-only phase. Results go to `measure/tracks/range_sequence_20261128/findings.md` (orchestrator). Scratch scripts live in `/home/daniebo/.cache/verbal-s1/`, outside the repository. No product file changes.

- [x] Task: Define the three tests and the pass rules 4919951
    - [x] Write the method, the inputs and the pass rule of each test at the top of `findings.md`.
      Evidence: `measure/tracks/range_sequence_20261128/findings.md` (Tests 1–3, inputs, methods, pass rules).
- [x] Task: Thai alignment test a5348dc
    - [x] Make three synthetic Thai takes with `mmx speech` (Daniel, 2026-11-28). The PR session had not answered, so the takes use `Thai_female_1_sample1` (default chosen under "complete autonomously"; internal test audio only). Evidence: `/home/daniebo/.cache/verbal-s1/thai/take-{a,b,c}.wav` (22.3 s, 21.1 s, 25.4 s).
    - [x] Run the current `alignTake` and a Thai-aware tokenizer (`Intl.Segmenter("th")`) in a scratch script.
    - [x] Record the beats with the correct status for each tokenizer.
      Evidence: PASS, Thai-aware 18/18, current 1/18 (`findings.md` Test 1; `/home/daniebo/.cache/verbal-s1/thai/align-result.json`).
- [x] Task: Half-word test a5348dc
    - [x] Transcribe one real Thai take with two free, local engines or settings (Typhoon window 30 s/1 s and 10 s/2 s on the joined takes).
    - [x] Project 20 cuts at fixed source times onto each transcript; count the half words under the midpoint rule.
    - [x] Propose the final projection rules (partial words, equal distance, a new transcript version).
      Evidence: gap-midpoint rule 2/20 half words, raw edges 4/20; rules kept (`findings.md` Test 2).
- [x] Task: Render speed test 41d4826
    - [x] Render a 10-minute 1080p source with one overlay through `renderMedia` under the heavy lock.
    - [x] Record the time, the peak memory and pass or fail (two times real time, 1,500 MB).
      Evidence: FAIL: smoke 4.1× real time and 4,522 MB; full run stopped by a frame timeout at 6,025 MB, second run stalled (`findings.md` Test 3).
- [x] Task: Decide the next two tracks 41d4826
    - [x] Write "go as written", "go with a change" or "stop" for script-first and for the live renderer, with the reason.
      Evidence: both "go with a change" (`findings.md` "Decision for the next tracks").
- [x] Task: Contract approval (Daniel) a5348dc
    - [x] Show Daniel the proposed projection rules and the operation table. Daniel said "complete the track autonomously" (2026-11-28), so the orchestrator approved the measured rules; Daniel can reverse them.
    - [x] Write the approved rules into spec.md "Projection rules". Evidence: spec.md "Approved after S1 (2026-11-28)".
- [x] Task: Measure - User Manual Verification 'Phase S1: Measure the three risks first' (Protocol in workflow.md) 2af444b
      Evidence: checkpoint 2af444b with a git note; manual check by the orchestrator under "complete autonomously".

## Phase S2: Edit a sequence of source ranges
_Story ref: spec.md#story-s2-edit-a-sequence-of-source-ranges_

Pure code only. The app does not change in this phase.

- [x] Task: Contract and schema definition (types: orchestrator; validators: claude haiku) 8c2f1a3
    - [x] Files: `packages/sequence/package.json`, `packages/sequence/src/index.ts`, `packages/sequence/src/types.ts`, `packages/sequence/src/time.ts`, `packages/sequence/src/validate.ts`, `packages/sequence/src/validate.test.ts`, `aliases.ts` (the `@verbal/sequence` alias), `tsconfig.json` (the `paths` entry; the repository has no per-package tsconfig), `package-lock.json` (the workspace link, `npm install --package-lock-only`).
    - [x] Types from spec D4 and the operation table. Validators refuse every case in the "Refusal" column with code and message.
      Evidence: 36 validate tests pass; lockfile adds only the workspace link (8 lines).
- [x] Task: Apply operations (codex luna: incomplete, self-reported FAIL; reassigned to claude haiku) 33ba7a7
    - [x] Files: `packages/sequence/src/apply.ts`, `packages/sequence/src/apply.test.ts`, `packages/sequence/src/apply.property.test.ts`.
    - [x] `apply(state, op, opId)` for `cut`, `restore`, `move`, `insertGap`, `setParagraphBreak`; the item identity rules of the spec; the input never changes.
    - [x] Identity tests: split, merge, a move that splits its own clip, a `to` point inside a split clip; two replays give equal ids.
    - [x] Property test: 1,000 seeded random lists keep the duration rule and the clip rule; cut then restore gives the start state (exact with ids when no gap touches the cut; equal coverage otherwise).
      Evidence: 68 tests pass. The worker found that the first restore rule misplaced a part at a clip start or across a gap; the spec restore row now has a 5-rule placement (2026-11-28).
- [x] Task: Linear history (deepseek flash) 4cbd969
    - [x] Files: `packages/sequence/src/history.ts`, `packages/sequence/src/history.test.ts`.
    - [x] `fold(initial, log, applyEdit)` with `undo` and `redo`; `nothing-to-undo`, `nothing-to-redo`; a new edit clears redo; labels for Undo and Redo.
      Evidence: 21 tests pass.
- [x] Task: Projection and selection (mimo 2.6 flash) c42c3eb
    - [x] Files: `packages/sequence/src/project.ts`, `packages/sequence/src/select.ts`, `packages/sequence/src/project.test.ts`, `packages/sequence/src/select.test.ts`, `packages/sequence/src/fixtures/thai.ts`, `packages/sequence/src/fixtures/english.ts`.
    - [x] Kept and removed words, view keys, paragraphs, the approved boundary rule on source-time neighbours, two occurrences of one range.
    - [x] A cut and a restore of the same words resolve to the same source range.
      Evidence: 49 tests pass. Orchestrator change: `gapPointAfterWord` takes the state, so it sees the real clip end and a following gap, and refuses an unknown or removed key instead of returning `null` (which means "the end").
- [x] Task: Compile for export (muse spark contributor) 38b6760
    - [x] Files: `packages/sequence/src/compile.ts`, `packages/sequence/src/compile.test.ts`, `packages/sequence/src/compile.property.test.ts`.
    - [x] `compileSequence(state)` gives `CompiledItem[]` (the same shape as `TimelineItem` in `packages/media/src/timeline.ts`); the compiled duration equals the sequence duration within one frame for 1,000 seeded lists.
    - [x] `frameBoundaries(items, fps)` rounds cumulative boundaries (spec D10); a 500-item sequence stays within one frame.
      Evidence: 15 tests pass. Orchestrator change: one test array typed as `CompiledItem[]` for `tsc`.
- [x] Task: Adapter and Thai search (hy4 flash free) 76774de
    - [x] Files: `packages/sequence/src/adapter.ts`, `packages/sequence/src/adapter.test.ts`, `packages/core/src/search.ts`, `packages/core/src/search.test.ts`.
    - [x] `toTranscriptDocument` with the spec limits; `normalise` keeps Thai letters; a Thai query matches across word boundaries.
      Evidence: 21 tests pass. Orchestrator change: the joined-word match runs only for a Thai query, so a Latin query with no spaces ("helloworld") keeps word boundaries; one test added.
- [x] Task: Docs
    - [x] JSDoc on each export. Orchestrator: add `packages/sequence` to `measure/tech-stack.md`.
      Evidence: `measure/tech-stack.md` "Package Layout". S2 gate: `vitest run packages/sequence packages/core/src/search` 210/210, `tsc --noEmit` clean, `eslint` clean.
- [ ] Task: Measure - User Manual Verification 'Phase S2: Edit a sequence of source ranges' (Protocol in workflow.md)

## Phase S3: Keep every edit in one project database
_Story ref: spec.md#story-s3-keep-every-edit-in-one-project-database_

The migration window opens in this phase. The first two tasks only add code. Tasks 3 to 6 are the storage switch and land as one commit (see "Migration window").

- [ ] Task: Store
    - [ ] Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`, `packages/core/package.json` (subpath `./project-db`), `aliases.ts` (the `@verbal/core/project-db` alias).
    - [ ] Schema from the spec; `user_version`, WAL, foreign keys; `createProjectDb`, `openProjectDb`, `addSource` (hash first, reuse or copy to `assets/sources/<hash>.<ext>`), `addTranscriptVersion(sourceId, …)`, `applyOperation` (one transaction; 409 and 422 results; `opId` retry with `replayed: true`), `stateAt(revision)`, `readTranscriptView`, and the empty state for a project with no active source.
- [ ] Task: Crash safety
    - [ ] Files: `packages/core/src/project-db.crash.test.ts`, `packages/core/src/fixtures/project-db-writer.mjs`.
    - [ ] A child process applies operations and is killed; the parent checks that every acknowledged operation is in the log and that the stored state equals the fold.
- [ ] Task: Switch group A: project lifecycle on the store
    - [ ] Files: `packages/core/src/project.ts`, `packages/core/src/project.test.ts`, `packages/core/src/library.ts`, `packages/core/src/library.test.ts`, `apps/web/server/fs-api.ts`, `apps/web/server/fs-api.test.ts`, `apps/web/server/project-api.ts`, `apps/web/server/project-api.test.ts`, `apps/web/server/project-lock.test.ts`, `apps/web/server/project-race.test.ts`.
    - [ ] `createProject`, `openProject`, `saveProject` and `replaceProjectMedia` keep their signatures and use `project.db`. An old folder gives the exact old-version message and no file changes. The lock and race tests use `project.db`.
- [ ] Task: Switch group B: sequence routes and the transcript route
    - [ ] Files: `apps/web/server/sequence-api.ts`, `apps/web/server/sequence-api.test.ts`, `apps/web/pages/api/sequence/index.ts`, `apps/web/pages/api/sequence/ops.ts`, `apps/web/pages/api/transcript.ts`, `apps/web/server/transcript-route.test.ts`, `apps/web/lib/api-client.ts`, `apps/web/lib/api-client.test.ts`.
    - [ ] The HTTP contract from the spec. Delete `PUT /api/transcript`, `saveTranscript` in the client and their tests. `GET /api/transcript` returns the adapter view until S5.
- [ ] Task: Switch group C: readers on the adapter
    - [ ] Files: `apps/web/server/cleanup-api.ts`, `apps/web/server/cleanup-api.test.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/storyboard-api.test.ts`, `apps/web/pages/api/transcribe/batch.ts`, `apps/web/server/batch-api.test.ts`, `apps/web/pages/api/export.ts`, `apps/web/server/export-route.test.ts`, `apps/web/server/transcribe-service.ts`, `apps/web/server/transcribe-service.test.ts`, `apps/web/server/transcribe-api.test.ts`.
    - [ ] Each reads `readTranscriptView(root)` instead of `transcript.json`. Transcription writes `addTranscriptVersion` for the active source (S4 adds the job's own source id).
- [ ] Task: Switch group D: freeze on the compiled sequence
    - [ ] Files: `packages/cleanup/src/freeze.ts`, `packages/cleanup/src/freeze.test.ts`, `apps/web/server/freeze-api.ts`, `apps/web/server/freeze-api.test.ts`.
    - [ ] Freeze reads `compileSequence`; `mapTimelineAnchors` maps by view key to sequence time; the result goes to the `freezes` table; delete its `isReordered` copy.
- [ ] Task: Measure - User Manual Verification 'Phase S3: Keep every edit in one project database' (Protocol in workflow.md)

## Phase S4: Transcribe again and change media without losing the cut
_Story ref: spec.md#story-s4-transcribe-again-and-change-media-without-losing-the-cut_

- [ ] Task: Transcription writes a version
    - [ ] Files: `apps/web/server/transcribe-service.ts`, `apps/web/server/transcribe-service.test.ts`.
    - [ ] A job records its source id at start and writes `addTranscriptVersion` for that source only; the sequence and its revision do not change.
    - [ ] A test changes the active source during a job: the version goes to the job's source, the active view does not change, and the result has the spec message.
- [ ] Task: Media changes create sources
    - [ ] Files: `apps/web/server/media-api.ts`, `apps/web/server/media-api.test.ts`, `apps/web/server/capture-api.ts`, `apps/web/server/capture-api.test.ts`, `apps/web/server/take-api.ts`, `apps/web/server/take-api.test.ts`, `apps/web/server/take-store.ts`, `apps/web/server/take-store.test.ts`, `apps/web/pages/api/assembly.ts`, `apps/web/server/assembly-route.test.ts`, `packages/media/src/import.ts`, `packages/media/src/import.test.ts`.
    - [ ] Each media change calls `addSource` (spec D2a: hash first, reuse or copy, never replace); `activeSourceId` moves. A repeated import reuses its source. Take files stay in the take store.
- [ ] Task: Linked-source check and media revision removal
    - [ ] Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`, `packages/core/src/project.ts`, `packages/core/src/transcript.ts`, `apps/web/pages/api/export.ts`, `apps/web/pages/api/transcript.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/transcribe-service.ts`.
    - [ ] The D3 check with its message. Delete `computeMediaRevision`, `mediaRevisionMismatch` and the `mediaRevision` field; the content hash replaces them.
- [ ] Task: Measure - User Manual Verification 'Phase S4: Transcribe again and change media without losing the cut' (Protocol in workflow.md)

## Phase S5: Edit the transcript through operations
_Story ref: spec.md#story-s5-edit-the-transcript-through-operations_

- [ ] Task: Client hook
    - [ ] Files: `apps/web/hooks/use-sequence.ts`, `apps/web/hooks/use-sequence.test.tsx`, `apps/web/lib/api-client.ts`.
    - [ ] `useSequence(root)`: projection, revision, save state, `send(intent)`; a queue of intents (kind and view keys); each intent resolves against the newest acknowledged state just before its send; a dropped intent is named; reload and a named message on 409 and 422.
- [ ] Task: Editor and workspace on the hook
    - [ ] Files: `apps/web/components/TranscriptEditor.tsx`, `apps/web/components/EditWorkspace.tsx`, `apps/web/pages/index.tsx`, `apps/web/components/transcript-editor.test.tsx`, `apps/web/components/edit-workspace.test.tsx`.
    - [ ] Cut, restore, move, gap and Split send operations; cleanup "accept" sends one `cut`; the keyboard and the one tab stop behave as before.
- [ ] Task: Save state and named Undo and Redo
    - [ ] Files: `apps/web/components/TopBar.tsx`, `apps/web/components/top-bar.test.tsx`, `apps/web/components/EditWorkspace.tsx`.
    - [ ] "Saved" on acknowledgement; Undo and Redo show the label from the server; disabled with no history.
- [ ] Task: Request time test
    - [ ] Files: `apps/web/server/sequence-api.perf.test.ts`, `packages/sequence/src/fixtures/long-transcript.ts`.
    - [ ] A 30-minute fixture (about 4,500 words, 200 cuts); 50 operations on a real `project.db`; median 100 ms or less, 95th percentile 150 ms or less.
- [ ] Task: Walkthrough and gate
    - [ ] Files: `tools/e2e/walkthrough.mjs`, `tools/e2e/ux-gates.mjs`, `tools/e2e/ux-budgets.json`.
    - [ ] The walkthrough edits through operations and checks the save state and the Undo name.
- [ ] Task: Measure - User Manual Verification 'Phase S5: Edit the transcript through operations' (Protocol in workflow.md)

## Phase S6: Export the sequence
_Story ref: spec.md#story-s6-export-the-sequence_

The migration window closes at the end of this phase.

- [ ] Task: Export job on a revision
    - [ ] Files: `apps/web/server/export-job.ts`, `apps/web/server/export-job.test.ts`, `apps/web/pages/api/export.ts`, `apps/web/server/export-route.test.ts`.
    - [ ] The job input names a sequence id and revision (spec D9a); it compiles `stateAt(revision)` and rounds with `frameBoundaries`; the result names the revision; `unknown-revision` gives 422; the D3 check runs first.
- [ ] Task: The Export button on a revision
    - [ ] Files: `apps/web/server/talk-ranges.ts`, `apps/web/server/talk-ranges.test.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/storyboard-api.test.ts`, `apps/web/lib/api-client.ts`, `apps/web/lib/api-client.test.ts`, `apps/web/components/DeliverWorkspace.tsx`, `apps/web/components/export-controls.test.tsx`.
    - [ ] `computeTalkItems` uses `compileSequence`; `exportStoryboard` sends `sequenceId` and the shown `revision`; a test proves that the storyboard talk ranges equal the plain export ranges of the same revision.
- [ ] Task: Real media check
    - [ ] Files: `apps/web/server/export-sequence.integration.test.ts`.
    - [ ] A frame-number and tone source made with FFmpeg `lavfi`; a cut, a move and a gap; check the order and the duration within one frame; an edit during the export leaves the export on its revision.
- [ ] Task: Close the migration window
    - [ ] Orchestrator: `npm run check`, the UX gate and `npm run e2e` pass through the heavy lock.
- [ ] Task: Measure - User Manual Verification 'Phase S6: Export the sequence' (Protocol in workflow.md)

## Phase S7: Retire the old edit model and correct the product definition
_Story ref: spec.md#story-s7-retire-the-old-edit-model-and-correct-the-product-definition_

- [ ] Task: Define acceptance criteria
    - [ ] Orchestrator: list each symbol of spec S7 and its remaining callers with `grep`.
- [ ] Task: Delete the replaced code
    - [ ] Files: `packages/core/src/transcript.ts`, `packages/core/src/transcript*.test.ts`, `packages/core/src/history.ts`, `packages/core/src/history.test.ts`, `packages/core/src/transcript-save.ts`, `packages/media/src/timeline.ts`, `packages/media/src/timeline.test.ts`, `apps/web/hooks/use-auto-save.ts`, `apps/web/hooks/use-auto-save.test.tsx`, `apps/web/hooks/use-transcript-document.ts`, `apps/web/hooks/use-transcript-document.test.tsx`, `packages/core/src/index.ts`.
    - [ ] Delete each symbol with no caller. Orchestrator: record each remaining caller and its owner track in `measure/tech-debt.md`.
- [ ] Task: Correct the product definition
    - [ ] Orchestrator: rewrite `measure/product.md` (spec S7).
- [ ] Task: Verify
    - [ ] `npm run check`, the UX gate and `npm run e2e` pass through the heavy lock.
    - [ ] The real Thai take run of the track-level criteria passes.
    - [ ] Record each worker model's token share for the track.
- [ ] Task: Measure - User Manual Verification 'Phase S7: Retire the old edit model and correct the product definition' (Protocol in workflow.md)
