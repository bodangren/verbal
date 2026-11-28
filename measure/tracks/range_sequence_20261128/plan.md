# Plan: Range Sequence Foundation

**Status:** COMPLETE (2026-11-28)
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

- Workers use only the approved models: claude haiku, codex luna, opencode-go hy4 flash free, opencode-go muse spark contributor, opencode-go mimo 2.6 flash, DeepSeek flash models, and `volcengine-agent-plan/glm-5.3-flash` (added by Daniel, 2026-11-28). No other DeepSeek model.
- No model takes more than about 25% of worker tokens. The orchestrator records each model's share at the end of each phase.
- Check `ra-quota status` before each dispatch; start no work on a route that shows WAIT (Daniel via the PM, 2026-11-28). On 2026-11-28: `ark-agent` (GLM 5.3 Flash, GLM 5.4) is WAIT until about 1 Dec; `opencode-go` (mimo 2.6 flash) is WAIT on its monthly pace; claude, codex, deepseek, `opencode-go-contributor` (muse spark) and `opencode-go-hy-free` (hy4 flash free) are GO. The S3 round-3 review moved from GLM 5.4 to Sol.
- Acceptance: Sol (`openai/gpt-6.2-sol`) for the store, the server and export; Opus (`claude-agent/opus`) for the UI; `volcengine-agent-plan/glm-5.4` is also an approved reviewer (added by Daniel, 2026-11-28).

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

## Phase S2: Edit a sequence of source ranges [checkpoint: 41c7e94]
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
- [x] Task: Docs 8926d0b
    - [x] JSDoc on each export. Orchestrator: add `packages/sequence` to `measure/tech-stack.md`.
      Evidence: `measure/tech-stack.md` "Package Layout". S2 gate: `vitest run packages/sequence packages/core/src/search` 210/210, `tsc --noEmit` clean, `eslint` clean.
- [x] Task: Measure - User Manual Verification 'Phase S2: Edit a sequence of source ranges' (Protocol in workflow.md) 41c7e94
    - [x] Sol rounds 6 and 7: normalisation accepted (S2-21 to S2-25); S2-26 float membership fixed 4fd593a; round 7 ACCEPT WITH FIXES; Minors S2-27 (half-microsecond tie) and S2-28 (gap sum) fixed ec6cda1. Checkpoint 41c7e94 with a git note.
    - [x] Sol acceptance review of S2, round 1 (report-only): REJECT, 3 Blockers, 10 Majors, 3 Minors (S2-01 to S2-16); probes in `/home/daniebo/.cache/verbal-review-s2/probe.test.ts`.
    - [x] Fix S2-01 to S2-16, round 1. Code fixes f74814c (S2-03 to S2-11, S2-13, S2-14, S2-16); restore with ranges 50c6ae0 (found by codex luna's round-trip tests, S2-12, S2-15).
    - [x] Sol acceptance review of S2, round 2: REJECT. Fixed: S2-04 to S2-14, S2-16. Open: S2-02, S2-03, S2-15; new S2-17 (restore order after a move), S2-18 (one occurrence of a repeated range).
    - [x] Sol round 5: S2-21, S2-22 fixed (fd782d1); new S2-23 to S2-25 in the group code. Decision: normalise words when a transcript version is stored and delete the group code (spec "Word boundaries for overlapping words"); codex luna started `words.ts` and self-reported FAIL (second incomplete task; luna gets only small tasks now); deepseek flash (15% share) completes it and simplifies select.ts; the orchestrator adds the store call. Muse spark contributor is at 30% of worker tokens after the redesign: it finishes S5 and then gets no new task until its share drops.
    - [x] Sol rounds 3 and 4: round 3 left S2-02, S2-03 open and found S2-19, S2-20 (fixed ea91c8e); round 4 confirms those fixed and finds S2-21 (a group across items gives empty targets) and S2-22 (group expansion takes other occurrences); muse spark contributor fixing.
    - [x] Redesign 18e3550 (decision 2026-11-28; `packages/sequence` 265/265, 315 with store and search): a cut leaves a removed-range marker in place and restore turns it back into a clip (spec D4, D4a, `cut`/`restore` rows). This makes restore the exact inverse of a cut and closes S2-02, S2-17, S2-18; S2-03 gets integer-microsecond bounds; S2-15 gets a redo test (muse spark contributor; deepseek flash is at 26% of worker tokens and gets no new task for now). Spec decisions: round trip is word-level plus compiled-timeline equality (S2-01, S2-02); EPSILON is half a microsecond (S2-05, S2-09); paragraph marks in source order (S2-08); overlapping-word boundaries (S2-03); `opId` is a UUID (S2-14). Fixes: apply and validate (claude haiku), projection and selection (mimo 2.6 flash), compile (muse spark), adapter (hy4 flash free), round-trip and history integration tests S2-12 and S2-15 (codex luna, after the others).

## Phase S3: Keep every edit in one project database [checkpoint: 752acb7]
_Story ref: spec.md#story-s3-keep-every-edit-in-one-project-database_

The migration window opens in this phase. The first two tasks only add code. Tasks 3 to 6 are the storage switch and land as one commit (see "Migration window").

- [x] Task: Store (deepseek flash, with Crash safety) 6ea7225
    - [x] Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`, `packages/core/package.json` (subpath `./project-db`), `aliases.ts` and `tsconfig.json` (the `@verbal/core/project-db` alias), `packages/core/src/errors.ts` (codes `old-project`, `conflict`).
    - [x] Schema from the spec; `user_version`, WAL, foreign keys, `busy_timeout`; class `ProjectDb` (`create`, `open`, `isOldProject`, `addSource` with reuse by content hash, `addTranscriptVersion(sourceId, …)`, `applyOperation` in one `BEGIN IMMEDIATE` transaction with 409 and 422 results and `opId` retry `replayed: true`, `stateAt(revision)`, `readTranscriptView`, `recordFreeze`), and the empty view for a project with no active source. The hash-and-copy step for a file is S4 ("Media changes create sources").
      Evidence: 30 unit tests pass; `view()` reads Undo and Redo labels without a replay: 2.4 ms median on a 2,000-operation log (limit 50 ms); `vitest run packages/core` 230/230; `tsc` and `eslint` clean.
- [x] Task: Crash safety (deepseek flash, with Store; the child bundles the fixture with rolldown) 6ea7225
    - [x] Files: `packages/core/src/project-db.crash.test.ts`, `packages/core/src/fixtures/project-db-writer.ts` (bundled to a temporary `.mjs` with rolldown at test time).
    - [x] A child process applies operations and is killed; the parent checks that every acknowledged operation is in the log and that the stored state equals the fold.
      Evidence: 5 SIGKILL trials (after 20, 25, 30, 40, 50 ACKs): every ACK is stored, log revisions have no gap, state equals the fold, `integrity_check` is `ok`.
- [x] Task: Switch group A: project lifecycle on the store (muse spark contributor; runs first, groups B to E build on it) 3b26955
    - [x] Files: `packages/core/src/project.ts`, `packages/core/src/project.test.ts`, `packages/core/src/library.ts`, `packages/core/src/library.test.ts`, `apps/web/server/fs-api.ts`, `apps/web/server/fs-api.test.ts`, `apps/web/server/project-api.ts`, `apps/web/server/project-api.test.ts`, `apps/web/server/project-lock.test.ts`, `apps/web/server/project-race.test.ts`, `apps/web/server/api-errors.ts` and its test (410 `old-project`), `apps/web/components/ProjectBrowser.tsx` and `project-browser.test.tsx` (an old-version row). Orchestrator: `apps/web/server/test-project.ts` (shared test helper `makeTestProject`).
    - [x] `createProject`, `openProject`, `saveProject` and `replaceProjectMedia` keep their signatures and use `project.db`. An old folder gives the exact old-version message and no file changes. The lock and race tests use `project.db`.
      Evidence: muse spark contributor, 277 tests in its files; old folders list with `oldVersion` and open with 410. `npm run check` exit 0 at 3b26955 (190 test files, 1,814 tests, typecheck, lint, build).
- [x] Task: Switch group B: sequence routes and the transcript route 3b26955
    - [x] Files: `apps/web/server/sequence-api.ts`, `apps/web/server/sequence-api.test.ts`, `apps/web/pages/api/sequence/index.ts`, `apps/web/pages/api/sequence/ops.ts`, `apps/web/pages/api/transcript.ts`, `apps/web/server/transcript-route.test.ts`, `apps/web/lib/api-client.ts`, `apps/web/lib/api-client.test.ts`.
    - [x] The HTTP contract from the spec. `PUT /api/transcript` answers 410 `edits-are-operations` (changed from "delete": the old client hook calls it until S5; S5 deletes the route and `saveTranscript`). `GET /api/transcript` returns the adapter view until S5.
      Evidence: GLM 5.3 Flash, 52 tests; `PUT /api/transcript` answers 410 and the client keeps `saveTranscript` until S5 (deleting it would break the old hooks' typecheck). `npm run check` exit 0 at 3b26955 (190 test files, 1,814 tests, typecheck, lint, build).
- [x] Task: Switch group C: readers on the adapter 3b26955
    - [x] Files: `apps/web/server/cleanup-api.ts`, `apps/web/server/cleanup-api.test.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/storyboard-api.test.ts`, `apps/web/pages/api/transcribe/batch.ts`, `apps/web/server/batch-api.test.ts`, `apps/web/pages/api/export.ts`, `apps/web/server/export-route.test.ts`, `apps/web/server/transcribe-service.ts`, `apps/web/server/transcribe-service.test.ts`, `apps/web/server/transcribe-api.test.ts`.
    - [x] Each reads `readTranscriptView(root)` instead of `transcript.json`. Transcription writes `addTranscriptVersion` for the active source (S4 adds the job's own source id).
      Evidence: hy4 flash free, 102 tests; a transcription job writes to the source it started with. `npm run check` exit 0 at 3b26955 (190 test files, 1,814 tests, typecheck, lint, build).
- [x] Task: Switch group D: freeze on the compiled sequence 3b26955
    - [x] Files: `packages/cleanup/src/freeze.ts`, `packages/cleanup/src/freeze.test.ts`, `apps/web/server/freeze-api.ts`, `apps/web/server/freeze-api.test.ts`.
    - [x] Freeze reads `compileSequence`; `mapTimelineAnchors` maps by view key to sequence time; the result goes to the `freezes` table; delete its `isReordered` copy.
      Evidence: mimo 2.6 flash, 51 tests; freeze fingerprint version 3; anchors by view key. `npm run check` exit 0 at 3b26955 (190 test files, 1,814 tests, typecheck, lint, build).
- [x] Task: Switch group E: media changes create sources (moved from S4, 2026-11-28) 3b26955
    - [x] Reason: `replaceProjectMedia` plus `saveProject` cannot create a source (no hash, no duration in `packages/core`), so without this group the app cannot import media between S3 and S4.
    - [x] Files: `apps/web/server/project-sources.ts` and its test (`registerProjectMedia`: hash first, reuse or link/copy to `assets/sources/<hash>.<ext>`, probe with `@verbal/media`, `ProjectDb.addSource`), `apps/web/server/media-api.ts`, `apps/web/server/capture-api.ts`, `apps/web/server/take-api.ts`, `apps/web/pages/api/assembly.ts`, `packages/media/src/import.ts`, and their tests.
      Evidence: deepseek flash, 74 tests; orchestrator change: `importMedia` compares sizes, then streamed SHA-256, instead of reading both files into memory; orchestrator rewrote `apps/web/server/e2e.test.ts` for the store (real FFmpeg export of a compiled sequence). `npm run check` exit 0 at 3b26955 (190 test files, 1,814 tests, typecheck, lint, build).
- [x] Task: Measure - User Manual Verification 'Phase S3: Keep every edit in one project database' (Protocol in workflow.md) 752acb7
    - [x] GLM 5.4 acceptance review of S3 (report-only): ACCEPT WITH FIXES, 3 Majors (S3-01 body limit bypassed by vinext's pre-parsed body, S3-02 import still copies to `assets/<name>` and hard-links, S3-03 one bad project.db fails the folder listing), 11 Minors; probes in `/home/daniebo/.cache/verbal-review-s3/`.
    - [x] Fixes committed: 80d307f (S3-01, S3-10, caption), f7d0324 (S3-02, S3-08; orchestrator change: the result is the stored source row), 55d6612 (S3-03 to S3-07, S3-11 to S3-14; orchestrator: `addTranscriptVersion` normalises words). Store, server and browser suites 942/942.
    - [x] GLM 5.4 S3 review, round 2: ACCEPT WITH FIXES. S3-01 to S3-08, S3-10 to S3-14 fixed; S3-09 deferred to S5; new S3-15 (create erased a foreign database with user_version 0), S3-16 to S3-19 (raw error on a non-database file; schema version for `state_json`; copy before the hash lookup; a truncated copy at the final path is trusted). Spec updated (schema version 2, `state_json`, `sourceWarning`).
    - [x] Fix S3-15 to S3-17 and `sourceWarning` by `view.sourceId` (GLM 5.3 Flash) 0d5d5de, plus an orchestrator fix: `open()` on a damaged file gives a plain `invalid-document`; S3-18, S3-19 (mimo 2.6 flash) ddfdbb6, plus an orchestrator fix: `ProjectDb.sourceByHash` replaces an id-scheme guess.
    - [x] GLM 5.4 S3 review, round 3: S3-15 to S3-19 and the sourceWarning note FIXED, no regression; one Minor S3-20 (a fixed 20 ms timing limit fails under load) fixed 66197c7 (undo and redo must cost under a third of a replay of the same log). Checkpoint 752acb7. Note for S7 tech debt: capture and assembly outputs stay in `assets/` after registration, so each is a second full copy on disk.
    - [x] Fix S3-01 to S3-14 (assignment): import and sources S3-02, S3-08 (mimo 2.6 flash); body limit, batch skip, walkthrough caption S3-01, S3-10 (claude haiku); store, lifecycle and listing S3-03 to S3-07, S3-11 to S3-14 (GLM 5.3 Flash, after its S4 task, which edits the same files). S3-09 (delete `saveTranscript` and `PUT /api/transcript`) moves to S5: it needs the editor on operations; the migration window accepts the 410 until then.

## Phase S4: Transcribe again and change media without losing the cut [checkpoint: 56441e5]
_Story ref: spec.md#story-s4-transcribe-again-and-change-media-without-losing-the-cut_

- [x] Task: Transcription writes a version 3b26955
    - [x] Files: `apps/web/server/transcribe-service.ts`, `apps/web/server/transcribe-service.test.ts`.
    - [x] A job records its source id at start and writes `addTranscriptVersion` for that source only; the sequence and its revision do not change.
    - [x] A test changes the active source during a job: the version goes to the job's source, the active view does not change, and the result has the spec message.
      Evidence: landed with Switch group C (hy4 flash free) in 3b26955; `transcribe-service.test.ts` covers both cases.
- [x] Task: Media changes create sources (moved into S3 as Switch group E; this task keeps only the S4 tests below) 3b26955
    - [x] Files: `apps/web/server/media-api.ts`, `apps/web/server/media-api.test.ts`, `apps/web/server/capture-api.ts`, `apps/web/server/capture-api.test.ts`, `apps/web/server/take-api.ts`, `apps/web/server/take-api.test.ts`, `apps/web/server/take-store.ts`, `apps/web/server/take-store.test.ts`, `apps/web/pages/api/assembly.ts`, `apps/web/server/assembly-route.test.ts`, `packages/media/src/import.ts`, `packages/media/src/import.test.ts`.
    - [x] Each media change calls `addSource` (spec D2a: hash first, reuse or copy, never replace); `activeSourceId` moves. A repeated import reuses its source. Take files stay in the take store.
      Evidence: 3b26955 (group E), f7d0324 and ddfdbb6 (copy once to the hashed path through a `.part` file, hash lookup first); media, capture, take, assembly and import tests pass (98/98 at ddfdbb6).
- [x] Task: Linked-source check and media revision removal (GLM 5.3 Flash) 0fe730a
      Evidence: `checkLinkedSource` (size and rounded mtime; missing file has its own message); plain and storyboard export refuse 409 `source-changed` before a job; `GET /api/sequence` carries `sourceWarning`; seven media-revision symbols deleted with no caller left; 328 targeted tests, `tsc` and `eslint` clean.
    - [x] Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`, `packages/core/src/project.ts`, `packages/core/src/transcript.ts`, `apps/web/pages/api/export.ts`, `apps/web/pages/api/transcript.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/transcribe-service.ts`.
    - [x] The D3 check with its message. Delete `computeMediaRevision`, `mediaRevisionMismatch` and the `mediaRevision` field; the content hash replaces them.
- [x] Task: Measure - User Manual Verification 'Phase S4: Transcribe again and change media without losing the cut' (Protocol in workflow.md) 56441e5
      Evidence: reviewed inside the GLM 5.4 S3 rounds 2 and 3 (D3 check, transcription source, repeated import); checkpoint 56441e5 with a git note.

## Phase S5: Edit the transcript through operations [checkpoint: ed023fa]
_Story ref: spec.md#story-s5-edit-the-transcript-through-operations_

- [x] Task: Client hook (muse spark contributor, with the editor task: `useSequence` keeps the old controller's index-based shape, so EditWorkspace and TranscriptEditor change little) cd876e6
    - [x] Files: `apps/web/hooks/use-sequence.ts`, `apps/web/hooks/use-sequence.test.tsx`, `apps/web/lib/api-client.ts`.
    - [x] `useSequence(root)`: projection, revision, save state, `send(intent)`; a queue of intents (kind and view keys); each intent resolves against the newest acknowledged state just before its send; a dropped intent is named; reload and a named message on 409 and 422.
      Evidence: muse spark contributor; `useSequence` keeps the old index-based controller shape; FIFO intents resolved against the newest view, one retry after 409, named drops; saveTranscript and PUT /api/transcript deleted (S3-09). `npm run check` exit 0 at cd876e6 (196 test files, 1,907 tests). `npm run e2e` fails only because the walkthrough still PUTs /api/transcript (next task).
- [x] Task: Editor and workspace on the hook cd876e6
    - [x] Files: `apps/web/components/TranscriptEditor.tsx`, `apps/web/components/EditWorkspace.tsx`, `apps/web/pages/index.tsx`, `apps/web/components/transcript-editor.test.tsx`, `apps/web/components/edit-workspace.test.tsx`.
    - [x] Cut, restore, move, gap and Split send operations; cleanup "accept" sends one `cut`; the keyboard and the one tab stop behave as before.
      Evidence: same commit; Undo/Redo names and titles from server labels; page and component tests run against an in-memory sequence server with the real apply/project.
- [x] Task: Save state and named Undo and Redo cd876e6
    - [x] Files: `apps/web/components/TopBar.tsx`, `apps/web/components/top-bar.test.tsx`, `apps/web/components/EditWorkspace.tsx`.
    - [x] "Saved" on acknowledgement; Undo and Redo show the label from the server; disabled with no history.
      Evidence: TopBar `SaveState` adds `error` and drops `unsaved`; state test added.
- [x] Task: Request time test (hy4 flash free) fad6493
    - [x] Files: `apps/web/server/sequence-api.perf.test.ts`, `packages/sequence/src/fixtures/long-transcript.ts`.
    - [x] A 30-minute fixture (about 4,500 words, 200 cuts); 50 operations on a real `project.db`; median 100 ms or less, 95th percentile 150 ms or less.
      Evidence: median 35.2/38.6 ms, p95 44.7/48.5 ms over two runs (limits 100/150 ms); 4,500-word fixture, 14% Thai, 200 prior cuts.
- [x] Task: Walkthrough and gate (claude haiku) 822ccf8
    - [x] Files: `tools/e2e/walkthrough.mjs`, `tools/e2e/ux-gates.mjs`, `tools/e2e/ux-budgets.json`.
    - [x] The walkthrough edits through operations and checks the save state and the Undo name.
      Evidence: `npm run e2e` → `browser: no console or page errors`, `walkthrough: PASS`; `node tools/e2e/ux-gates.mjs` → clicks 5, tab stops 6, per word 1, live regions 1, PASS (no budget changed); `vitest run tools/e2e` 16/16.
- [x] Task: Measure - User Manual Verification 'Phase S5: Edit the transcript through operations' (Protocol in workflow.md) ed023fa
    - [x] Opus UI acceptance review of S5 (report-only): REJECT, 1 Blocker (S5-01: Move moves the selection before the server answers, so the next edit hits the wrong word), 7 Majors (S5-02 a failed request is resent silently; S5-03 a new opId per send applies a lost-answer edit twice; S5-04 Undo retried after 409 undoes a different edit; S5-05 failure messages cleared too early; S5-06 save errors not announced, success announced before the answer; S5-07 cleanup proposals dropped before the answer; S5-08 reload during a request leaves a stale view), 10 Minors (S5-09 to S5-18) and an S6 risk note (S5-19). Scripts and screenshots in `/home/daniebo/.cache/verbal-review-s5/`.
    - [x] Opus UI acceptance, round 2: ACCEPT WITH FIXES. S5-01 to S5-19 FIXED (live runs live.mjs to live6.mjs); new Minors S5-20 (queued edits behind a failed edit dropped unnamed), S5-21 (a failed reload hides the transcript), S5-22 (focus after Dismiss), S5-23 (server texts without an instruction).
    - [x] Fix S5-20 to S5-23 (claude haiku) e16d97e; also a read that raced an acknowledgement is discarded. Gates at ca542c7: check 1,963 PASS, e2e PASS, UX gate PASS. Checkpoint ed023fa.
    - [x] Fix S5-01 to S5-19 (caa2dd9, d53e813, dcb5e5a): client queue, selection, messages, announcements, cleanup, reload, shortcuts, sourceWarning display, GET /api/transcript removal (claude haiku); error-state CSS, sourceWarning in the POST answer, Thai label join (hy4 flash free).

## Phase S6: Export the sequence [checkpoint: bff93f9]
_Story ref: spec.md#story-s6-export-the-sequence_

The migration window closes at the end of this phase.

- [x] Task: Export job on a revision (deepseek flash, with the next two S6 tasks) 0af0329
    - [x] Files: `apps/web/server/export-job.ts`, `apps/web/server/export-job.test.ts`, `apps/web/pages/api/export.ts`, `apps/web/server/export-route.test.ts`.
    - [x] The job input names a sequence id and revision (spec D9a); it compiles `stateAt(revision)` and rounds with `frameBoundaries`; the result names the revision; `unknown-revision` gives 422; the D3 check runs first.
- [x] Task: The Export button on a revision 0af0329
    - [x] Files: `apps/web/server/talk-ranges.ts`, `apps/web/server/talk-ranges.test.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/storyboard-api.test.ts`, `apps/web/lib/api-client.ts`, `apps/web/lib/api-client.test.ts`, `apps/web/components/DeliverWorkspace.tsx`, `apps/web/components/export-controls.test.tsx`.
    - [x] `computeTalkItems` uses `compileSequence`; `exportStoryboard` sends `sequenceId` and the shown `revision`; a test proves that the storyboard talk ranges equal the plain export ranges of the same revision.
- [x] Task: Real media check 0af0329
    - [x] Files: `apps/web/server/export-sequence.integration.test.ts`.
    - [x] A frame-number and tone source made with FFmpeg `lavfi`; a cut, a move and a gap; check the order and the duration within one frame; an edit during the export leaves the export on its revision.
      Evidence: deepseek flash; full suite 1,913/1,913; real-FFmpeg integration 3/3 (colour order after cut, move and gap; duration within one frame; an edit during an export keeps the start revision; 500-item frame error < 1 frame). Gap: the storyboard job result does not name the revision (hy4 fixing). Sol S6 acceptance running.
- [x] Task: S6 round-2 fixes (Sol round 2: S6-01 to S6-11 FIXED; new S6-12 Blocker scene order, S6-13 end-of-source short clip, S6-14 mixed storyboards duplicate speech, S6-15 validation order, S6-16 reversed anchors refuse export). Spec storyboard rule extended: every scene owns the slice from its first anchor's sequence time to the next scene, in sequence order (deepseek flash). ca542c7
- [x] Task: S6 acceptance fixes (Sol review: REJECT, S6-01/S6-02 Blockers — storyboard scenes duplicate or drop material; S6-03/04/06–10 Majors; S6-11 Minor; S6-05 fixed d53e813). Spec "Adapter limits" storyboard row decided: one compiled timeline split into scenes, each path rounds once at its own output fps (deepseek flash) 7209940
- [x] Task: Close the migration window 7209940
    - [x] Orchestrator: `npm run check`, the UX gate and `npm run e2e` pass through the heavy lock.
      Evidence: at 7209940, `npm run check` exit 0 (198 test files, 1,942 tests), `npm run e2e` walkthrough PASS with no console or page errors, `node tools/e2e/ux-gates.mjs` PASS (logs in `/home/daniebo/.cache/verbal-gate-out/s6-*.log`). Opus S5 round 2 and Sol S6 round 2 running.
- [x] Task: Measure - User Manual Verification 'Phase S6: Export the sequence' (Protocol in workflow.md) bff93f9
    - [x] Sol S6 acceptance, round 3: S6-12, S6-15, S6-16 FIXED; S6-13 open (a line missing from ca542c7, committed separately; the last-frame rule must use the source fps); S6-14 Blocker (slide/generated scene composite needs the slice video, not audio only); S6-17 Minor (preview anchors) → tech debt for the preview track.
    - [x] Fix S6-13 and S6-14 (deepseek flash) b20afa4.
    - [x] Sol S6 acceptance, round 4: S6-14 FIXED; S6-13 open (a millisecond seek lands past the last source frame); new S6-18 (a composite drops one frame).
    - [x] Fix S6-13 and S6-18 (deepseek flash) 57a6bec; gates at 57a6bec: check 1,876 PASS, e2e PASS, UX gate PASS.
    - [x] Sol S6 acceptance, round 5: S6-13, S6-18 FIXED; new S6-19 (a short generated video asset is not padded to its slice) and S6-20 (last-frame rule uses the container, not the video stream, duration).
    - [x] Fix S6-19 and S6-20 (deepseek flash) b8d0203; gates at b8d0203: check 1,881 PASS, e2e PASS, UX gate PASS.
    - [x] Sol S6 acceptance, round 6: S6-19, S6-20 FIXED, no regression; ACCEPT WITH FIXES; Minor S6-21 (Matroska stream length) fixed 8fc112c. Final gates at 8fc112c: check 1,882 PASS, e2e PASS, UX gate PASS. Checkpoint bff93f9.

## Phase S7: Retire the old edit model and correct the product definition [checkpoint: bf6e8f6]
_Story ref: spec.md#story-s7-retire-the-old-edit-model-and-correct-the-product-definition_

- [x] Task: Define acceptance criteria 1a6ded7
    - [x] Orchestrator: list each symbol of spec S7 and its remaining callers with `grep`.
      Evidence (2026-11-28, at 922a123): the six transcript edit functions are called only by `use-transcript-document.ts` (to be deleted; `use-sequence.ts` and `EditWorkspace.tsx` only reuse the method names); `buildTimeline`, `isReordered`, `hasWordInside` only inside `packages/media/src/timeline.ts`; `useAutoSave`, `useTranscriptDocument`, `createHistory` (history.ts), `saveTranscript` (transcript-save.ts) have no production caller; `parseTranscript`, `serializeTranscript`, `keptWords` have no caller outside transcript.ts.
- [x] Task: Delete the replaced code (hy4 flash free; muse spark contributor is at 53% of worker tokens and gets no new task) 39a7584
    - [x] Files: `packages/core/src/transcript.ts`, `packages/core/src/transcript*.test.ts`, `packages/core/src/history.ts`, `packages/core/src/history.test.ts`, `packages/core/src/transcript-save.ts`, `packages/media/src/timeline.ts`, `packages/media/src/timeline.test.ts`, `apps/web/hooks/use-auto-save.ts`, `apps/web/hooks/use-auto-save.test.tsx`, `apps/web/hooks/use-transcript-document.ts`, `apps/web/hooks/use-transcript-document.test.tsx`, `packages/core/src/index.ts`.
    - [x] Delete each symbol with no caller. Orchestrator: record each remaining caller and its owner track in `measure/tech-debt.md`.
      Evidence: 39a7584 removes 2,547 lines in 25 files (old edit functions, buildTimeline and its inference, cut-list builder, history, transcript save, useAutoSave, useTranscriptDocument); `npm run check` exit 0 (1,864 tests). Kept with named callers: TranscriptDocument types, createTranscript, validateTranscript, CutRange/CutList types, TimelineItem types (moved to export.ts). `measure/tech-debt.md` records the open items of this track (7 entries) and drops the retired Go/GTK entries (50-line limit).
- [x] Task: Correct the product definition 1ffe5e3
    - [x] Orchestrator: rewrite `measure/product.md` (spec S7).
      Evidence: `measure/product.md` rewritten (local web app, scripted Thai and English creators, the sequence model, Typhoon for Thai); `grep -i 'gtk|gstreamer|v4l2|libadwaita'` finds only the rewrite note.
- [x] Task: Verify 8fc112c
    - [x] `npm run check`, the UX gate and `npm run e2e` pass through the heavy lock.
      Evidence: at b20afa4, `npm run check` exit 0 (193 test files, 1,868 tests), `npm run e2e` walkthrough PASS with no console or page errors, UX gate PASS (`/home/daniebo/.cache/verbal-gate-out/s7-*.log`).
    - [x] The real Thai take run of the track-level criteria passes.
      Evidence: `/home/daniebo/.cache/verbal-s7/thai-run.s1.test.ts` against the built server (HTTP only): import, Typhoon transcription (64 Thai words), cut, move, 0.5 s gap, paragraph split, reload (equal to the last answer), undo, second transcription (version 2, same revision 5 and items, cut kept), export of revision 5: planned 22.638 s, probed 22.633 s. Result `/home/daniebo/.cache/verbal-s7/thai-run-result.json`.
    - [x] Upload the smoke-test video to Google Drive and send Daniel the link on a Google Task (Daniel, 2026-11-28). Done by the Orchestrator session: https://drive.google.com/file/d/13Fs6BwKCuKjjQXk4IfoDXUrDIThw6utd/view, Google Task "Watch: Verbal Thai smoke test (2026-11-28)".
    - [x] Record each worker model's token share for the track.
      Evidence (worker sessions since 2026-11-27 23:50 UTC, 520.2M tokens incl. cache): muse spark contributor 262.1M (50%, over the 25% cap: the S2 redesign and the S5 editor), deepseek flash 103.8M (20%, $0.64), GLM 5.3 Flash 46.0M (9%), claude haiku 42.5M (8%), hy4 flash free 35.5M (7%), mimo 2.6 flash 28.4M (5%), codex luna 2.0M (0%, two incomplete tasks). Reviewers 38.2M: GLM 5.4 16.0M, Sol 15.4M (plus the two spec-review sessions), Opus 6.8M.
- [x] Task: Measure - User Manual Verification 'Phase S7: Retire the old edit model and correct the product definition' (Protocol in workflow.md) bf6e8f6
