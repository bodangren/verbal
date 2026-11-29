# Plan: Script-First Recording

**Status:** IN PROGRESS
**Created:** 2026-11-28
**Spec:** [spec.md](./spec.md)
**Check command:** inner loop `npx vitest run --changed HEAD~1` (or `--since-last-run`) or targeted `npx vitest run <files>`; every phase ends with the full `npm run check` through the heavy lock; the UX gate and `npm run e2e` at S5 and S6 (orchestrator).
**Graph:** `graph.db` is missing, so the plan has no blast-radius lines. Each task names its files from the flow map and `grep` on 2026-11-28.

---

## Worker rules (every task)

- Red first: write the failing test, run it, see it fail for the stated reason, then fix.
- While iterating, run `npx vitest run --changed HEAD~1` (or `npx vitest run --since-last-run`, or the targeted files) through the heavy lock:
  `HEAVY_PRIORITY=p2 HEAVY_MIN_AVAIL_MB=1500 bash /home/daniebo/Desktop/advantage-pr/scripts/jobs/heavy-run.sh -c '<command>'`.
  The orchestrator runs the full suite at every gate: `npm run check` at the end of each phase, the UX gate and `npm run e2e`.
- A demo or test server is not a heavy job: start it outside heavy-run and stop it when the run ends (PM, 2026-11-28).
- Set `TMPDIR=/home/daniebo/.cache/verbal-tmp` for every command.
- Before each dispatch, the orchestrator lists the direct callers and the affected tests (`grep`) and adds them to the task's file list.
- Add new contracts before their consumers. The existing take path keeps working until the draft path replaces it in S6.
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
- Acceptance (Daniel via the PM, 2026-11-29): Sol (`openai/gpt-6.2-sol`) only, one reviewer per round, for the whole phase: store, server, pipeline, Studio and cards. No Opus reviews and no second reviewer in parallel. (Until 2026-11-29 Opus reviewed the UI; those rounds stay recorded below.)

---

## Phase S0: Spec review

- [x] Task: Independent spec review, fix every finding (Sol)
    - [x] Round 1: Sol, ACCEPT WITH FIXES (14 Major, 4 Minor: SF-01 to SF-18). Every finding applied to `spec.md` and this plan; record in `spec-review.md`.
    - [x] Round 2: Sol, ACCEPT WITH FIXES (8 resolved, 10 partial, 0 open; new SF2-01 to SF2-13, 11 Major, 2 Minor). Every finding applied; record in `spec-review.md`.
    - [x] Round 3: Sol, ACCEPT; five Minor points fixed by default. Commits `32d2ad7`, `820e8ae`, `726e471`; record in `spec-review.md`.

## Phase S1: Align Thai and English scripts correctly [checkpoint: fc7562e]
_Story ref: spec.md#story-s1-align-thai-and-english-scripts-correctly_

- [x] Task: Thai-aware tokens (D3) `1bf34e3`
    Evidence: claude haiku; `packages/takes/src/tokens.ts`; English changes accepted with tests (`5,000` one token, `café` keeps `é`, punctuation-only words take no slot); Red: `ๆ` rule off → 5 failed; green: 78 tests in 10 files, `tsc --noEmit` and eslint exit 0.
    - [ ] Files: `packages/takes/src/tokens.ts` (new), `packages/takes/src/tokens.test.ts` (new), `packages/takes/src/align.ts`, `packages/takes/src/align.test.ts`, `packages/takes/src/index.ts`.
    - [ ] `tokenize(text, language)` with `Intl.Segmenter`; each token keeps original and normalized text; the `ๆ` repeat rule; concatenation matching of consecutive tokens in both directions. English results unchanged.
- [x] Task: Thai fixtures from the S1 run (baseline and final) `1bf34e3`
    Evidence: `packages/takes/src/fixtures/thai-s1.json` (baseline only; the D6 task adds `final`), `align-thai.test.ts`: 18/18; Take B beat 3 coverage 1.0 (was 0.86).
    - [ ] Files: `packages/takes/src/fixtures/thai-s1.json` (new: script, the three takes' Typhoon words, the 18 baseline statuses, the final statuses), `packages/takes/src/align-thai.test.ts` (new).
    - [ ] Baseline: 18 of 18 without D6. Take B beat 3 coverage at least 0.95.
- [x] Task: Number and name check (D6) `03ca260`
    Evidence: deepseek flash; `packages/takes/src/numbers.ts`; D6 contract table in `align.test.ts`; final fixture: Take A beat 5 `bungled` with `number`, 17 unchanged; non-standard runs ("two fourteen", "nineteen ninety-eight", Thai digit-by-digit) give no values; Red outputs recorded; 91 tests in scope, `tsc --noEmit` and eslint exit 0. Limit: English "one" can read as a number (tech debt).
    - [ ] Files: `packages/takes/src/numbers.ts` (new), `packages/takes/src/numbers.test.ts` (new), `packages/takes/src/align.ts`, `packages/takes/src/align-thai.test.ts`, `packages/takes/src/index.ts`.
    - [ ] The supported number forms; every row of the D6 contract table; final fixture: Take A beat 5 `bungled` with `number`, the other 17 unchanged.
- [x] Task: Thai word counts and the prompter jump `b20f50e`
    Evidence: codex luna; `countWords`/`splitBeats` use `tokenize` (Thai detected by script); `rereadBeat` Thai jump test; English `well-known don't` = 3 (test); WPM read as "words per minute" by screen readers (orchestrator fixed the markup to `sr-only` text); 119 tests in 9 files, eslint exit 0. Open: the prompter line model assumes 8 words per line, which is short for Thai (tech debt).
    - [ ] Files: `packages/takes/src/beats.ts`, `packages/takes/src/beats.test.ts`, `apps/web/hooks/use-studio.ts`, `apps/web/hooks/use-studio.test.tsx`, `apps/web/components/Teleprompter.tsx`, `apps/web/components/teleprompter.test.tsx`, `apps/web/components/StudioOverlay.tsx`, `apps/web/components/IngestWorkspace.tsx`, `apps/web/pages/index.tsx` (callers of the changed exports only).
- [x] Task: Fix the Sol S1 acceptance findings (round 1: REJECT, 7 Major, 5 Minor)
    - [x] Aligner and numbers: A02 concatenation inside the alignment, A03 number units and realistic tests, A04 one owner per take word, A05 numbers compared in aligned order, A06 punctuation ends a number, A07 strict composition, A08–A10, A12 size limit (claude haiku). `2cfd37b`
        Evidence: Red per finding recorded; 147 tests in the finish set; Thai results unchanged (Take B beat 3 = 1.0, Take A beat 5 `bungled` with `number`). D3/D6 amended: number step inside the alignment (a unit before alignment lowered Take A beat 5 to 0.82).
    - [x] Prompter: A01 jump from the rendered beat position, browser check in the e2e walkthrough (codex luna; orchestrator fixed the offset-parent frame, the per-tick re-measure, and froze the page clock for the check). `b234508`
        Evidence: e2e PASS, beat 2 to guide 0.22 px.
    - [x] Gate after the fixes: `npm run check` 2,141 passed, 3 skipped; `npm run e2e` PASS.
    - [x] Sol acceptance round 2: REJECT (8 resolved, 4 partial; new B01–B04 Major, B05 Minor). Fixes: numbers proved only by a whole spoken number of equal value, number-only beats, Thai `เอ็ด`/`สิบ` rules, trailing-space separators (claude haiku, `71e4dbf`); reduced-motion jump (orchestrator, `bdadf16`).
        Evidence: `npm run check` 2,153 passed, 3 skipped; `npm run e2e` PASS, beat 2 to guide 0.22 px in both motion modes; Thai results unchanged.
    - [x] Sol acceptance round 3: ACCEPT WITH FIXES (8 resolved, A07 partial; C01 Major: Thai implicit ten `หนึ่งร้อยสิบ`; two Minor points). No further architecture change needed.
    - [x] Fix C01 and the two Minor points (claude haiku). `c1bddb8`
        Evidence: `npm run check` 2,158 passed, 3 skipped; `npm run e2e` PASS (beat 2 to guide 0.22 px, both motion modes); 18 Thai results unchanged.
    - [x] Spec: D3, D6 and NFR5 updated for A02–A11 (orchestrator).
- [x] Task: Measure - User Manual Verification 'Phase S1: Align Thai and English scripts correctly' (Protocol in workflow.md)
    Evidence: Sol acceptance (round 3 ACCEPT WITH FIXES, fixes applied); gate above; verification report in the git note of the checkpoint commit; manual steps offered to Daniel (no gate waits on them).

## Phase S2: Store the spoken language per project [checkpoint: 656cc2f]
_Story ref: spec.md#story-s2-store-the-spoken-language-per-project_

- [x] Task: Schema version 3 (spec "Data") `50a2d3b`, `5d7f03e`
    - [ ] Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`, `packages/core/src/project-db.crash.test.ts`, `packages/core/src/fixtures/project-db-writer.ts`, `packages/core/src/index.ts`.
    - [ ] Migration tests: a migrated project has NULL language and a new project stores `auto`; open a populated version 2 database; source IDs, transcript versions, sequence revisions and operation history unchanged; reopen without a second migration; roll back a failed migration; refuse unsupported versions; legacy take files untouched.
    - [x] Migration, version 3 tables, language, takes, markers, Keep decisions, step commits (deepseek flash; orchestrator: the migration ends at a literal version 3). `50a2d3b`
        Evidence: 667 tests in `packages/core` and `apps/web/server`; migration tests: data unchanged, reopen, rollback (stray `takes` table), versions 1 and 4 refused, legacy files untouched; `tsc --noEmit` and eslint exit 0.
    - [x] One-transaction draft apply on an explicit sequence ID, without selecting its source (D8) (codex luna). `5d7f03e`
        Evidence: `applyDraft` shares `applyEditOperation` with `applyOperation`; 8 tests (atomic two steps with reverse Undo, state handoff, null step, zero steps, replay, refusal after a manual edit, active-source isolation, rollback); 675 tests in `packages/core` and `apps/web/server`; tsc and eslint exit 0. Keep superseded by Swap and Cut moves to S5, with the `swap` operation.
- [x] Task: The language reaches transcription (D4) `9346eb1`
    Evidence: deepseek flash; `th`/`en`/`auto`/NULL policy and `localOnly` (`mode: "none"`, never cloud); one resolution per job shared by the provider and the starting source (orchestrator follow-up); take route resolves from the project; projects route PATCH `language`; 749 tests in `apps/web/server`, `apps/web/lib`, `packages/core`; tsc and eslint exit 0.
    - [ ] Files: `apps/web/server/asr-resolve.ts`, `apps/web/server/asr-resolve.test.ts`, `apps/web/server/transcribe-service.ts` and its test (`providerFor()` and `startingSource()` through one resolver), `apps/web/server/take-transcript.ts` and its test, `apps/web/pages/api/projects.ts` and the project route test, `apps/web/lib/api-client.ts`, `apps/web/lib/api-client.test.ts`.
    - [ ] `th`, `en`, `auto` policies; the job fixes its language and engine at start; no cloud fallback for the draft path.
- [x] Task: The language control in the Studio and Ingest `2ceee83`
    Evidence: codex luna; `SpokenLanguageControl` (radio group, arrow keys, unset hint, save with revert and live region) in the Studio script panel (disabled while recording or uploading) and in Ingest, shared state in `pages/index.tsx`; orchestrator fixed a stale choice across views and duplicate description IDs (Red tests first); 368 tests, tsc and eslint exit 0; e2e PASS (worker run).
    - [ ] Files: `apps/web/components/StudioOverlay.tsx`, `apps/web/components/IngestWorkspace.tsx`, `apps/web/pages/index.tsx`, their tests.
- [x] Task: Measure - User Manual Verification 'Phase S2: Store the spoken language per project' (Protocol in workflow.md)
    Evidence: Sol and Opus accepted (round 2); gate below; report in the git note of the checkpoint; manual steps offered to Daniel (no gate waits on them).
    - [x] Gate: `npm run check`, `npm run e2e`; Sol acceptance (store, server); Opus acceptance (control).
    - [x] Opus round 1: REJECT (U01 no visible selected state, U02 save lands on the wrong project; U03–U06 Major; U07–U12 Minor). Fixes: codex luna.
    - [x] Sol round 1: REJECT (A01 cloud precedence, A02 replay ownership, A03 transcript version, A04 step transitions; A05–A07 Minor). D4 now defines the operator-mode precedence. Fixes: deepseek flash (store; resolver and route).
    - [x] Sol fixes: resolver operator mode and route body errors `dae6110`; store ownership, transcript version, step order, legacy transcript and Undo content tests `e5cac44` (deepseek flash). Evidence: 721 tests in `packages/core` and `apps/web/server`; tsc and eslint exit 0.
    - [x] Opus fixes U01–U10, U12 (codex luna; U11 optional, skipped) `a9fa4a0`: checked style, `use-project-language` hook (root and request guards, unknown and error states), `.field` wrapper, `aria-disabled` radios, null-state arrows, safe error copy; `pages/index.tsx` back to 844 lines. Orchestrator proved the save and load guards with Red runs (guards removed: 2 and 1 failures) and reordered the stale-load test so it catches the race. Evidence: 399 tests, page-size test, tsc, eslint, e2e PASS (worker run).
    - [x] Sol round 2: ACCEPT (A01–A07 resolved; three Minor points moved to the S4 draft-job task).
    - [x] Opus round 2: ACCEPT (U01–U10, U12 resolved). Orchestrator fixed its Minor points `f43a4ab`: a failed open keeps the open project (regression from a9fa4a0; Red test first), a disabled checked option stays readable, the stylesheet test reads its file from `__dirname`.
    - [x] Gate: `npm run check` 2,252 passed, 3 skipped; `npm run e2e` PASS.

## Phase S3: Retry a beat while recording [checkpoint: 9315d84]
_Story ref: spec.md#story-s3-retry-a-beat-while-recording_

- [x] Task: Next and Retry markers in the Studio `722e74b`
    Evidence: codex luna; start/next/retry markers on `performance.now()` from recorder start, 0.25 s minimum, "Last beat.", transport buttons and `N`/`R`, focus back on Stop, live region; clock base in a ref reset with each jump (Red: base reset removed → 7.75 instead of 0.25); Reread reset too (pre-existing bug, Red 10.25 instead of 4.25); take language kept as the project language (null stays null); 389 tests, tsc and eslint exit 0, e2e PASS.
    - [ ] Files: `apps/web/hooks/use-studio.ts`, `apps/web/hooks/use-studio.test.tsx`, `apps/web/components/StudioOverlay.tsx`, `apps/web/components/StudioHost.tsx`, `apps/web/components/Teleprompter.tsx`, `apps/web/components/teleprompter.test.tsx`, `apps/web/lib/capture-recorder.ts` and its test (only if media timing changes).
    - [ ] Buttons and keys `N` and `R`; marker list and prompter clock change together; ignore repeat, modified keys, editable targets, zero-length duplicates, countdown, upload and Stop; the live region; focus stays on Stop.
    - [ ] Tests: rapid Retry presses, presses during the countdown, a jump while the clock runs, Stop focus.
- [x] Task: Store the take, its script snapshot and its markers `469d5a3`
    Evidence: deepseek flash; pure `packages/takes/src/markers.ts` (validation before mapping, linear map, attempt intervals, 1 ms precision; 22 tests); upload carries markers, script, language, recorded seconds; server stores the take and markers in `project.db` (legacy `takes.json` kept until S6); NULL language stores `VERBAL_ASR_LANGUAGE` (`th`/`en`) or `auto`; invalid markers keep the upload, store the reason, answer 422; 985 tests, tsc and eslint exit 0. S4 note: keep the `.upload` file after a failed normalize.
    - [ ] Files: `apps/web/server/take-api.ts`, `apps/web/server/take-api.test.ts`, `apps/web/server/take-store.ts`, `apps/web/server/take-store.test.ts`, `apps/web/pages/api/takes.ts`, `apps/web/server/takes-route-config.test.ts`, `apps/web/lib/api-client.ts`, `apps/web/lib/api-client.test.ts`.
    - [ ] Validation of original times against the recorded duration, then the D2 map, then validation of mapped intervals against the source. Tests: reported and probed durations differ; unknown beat ID; wrong attempt number; markers at Stop.
- [x] Task: Measure - User Manual Verification 'Phase S3: Retry a beat while recording' (Protocol in workflow.md)
    Evidence: Opus accepted (round 2), Sol accepted (round 4); gate below; report in the git note of the checkpoint; manual steps offered to Daniel (no gate waits on them).
    - [x] Gate: `npm run check`, `npm run e2e`; Sol acceptance (markers module, server); Opus acceptance (Studio).
    - [x] Sol round 1: REJECT (A01 mapping not connected, A02 unmarked takes, A03 atomicity, A04 upload deleted, A05 malformed markers lose the upload, A06 Stop clock; A07–A09 Minor). Spec: D2 Stop clock and precision, D5 unmarked takes, upload retention. Fixes: deepseek flash (server, module); A06 with the Opus findings.
    - [x] Opus round 1: ACCEPT WITH FIXES (U01 Thai keyboard codes, U02 key press steals focus, U03 transport at 360 px; U04–U11 Minor). Decisions: Home does nothing while recording; Next and Retry resume the prompter like Reread. Fixes with Sol A06: codex luna.
    - [x] Sol fixes A01–A05, A07–A09 (deepseek flash) `d691cf1`: mapped-marker check after normalization, `isUnmarked`, `recordTakeUpload` in one transaction with the file written under the lock, upload kept, malformed markers through the refusal path, microsecond precision, one `takeLanguage` policy, limits and base64 check. Evidence: 1,249 tests, tsc and eslint exit 0.
    - [x] Opus fixes U01–U11 and Sol A06 (codex luna) `b5ecba1`: `KeyN`/`KeyR` codes, key presses keep focus, transport wraps at 360 px with hints hidden, Stop endpoint captured before the async stop at marker precision, "Last beat." in the live region, Home ignored while recording, Next tick test (Red 7.75 vs 4.25), Thai marker test, `aria-keyshortcuts`, 44 px coarse buttons, one key listener, Next/Retry resume the prompter. Evidence: 400 tests, tsc, eslint, e2e PASS (worker run).
    - [x] Opus round 2: ACCEPT (U01–U11 resolved). Orchestrator fixed four Minor points `1ae1190`: transport centred without a transform (full width before wrapping), Reset disabled while recording, a repeated "Last beat." is spoken again, the Thai marker test takes its offset from the segmenter (Red tests first).
    - [x] Sol round 2: REJECT (A03 partial, B01 Major: normalization keeps no upload identity; A07 partial and two test gaps Minor). Fix: one immutable upload identity per upload (deepseek flash).
    - [x] Sol B01/A03 and Minor fixes (deepseek flash) `80ddabb`: `takes/<takeId>.<uploadId>.upload`, commit or delete the new file, the earlier upload removed only after the commit, normalization publishes only when its upload is current; integer microsecond endpoints; mapped-times and refusal tests. Evidence: 1,312 tests, tsc and eslint exit 0.
    - [x] Sol round 3: REJECT (A03, A07 resolved; B01 partial; C01 Major: final rename outside the lock; three Minor). Fixes (deepseek flash) `bf29861`: rename inside the identity-checked lock (race test Red 'normalized 1' vs 'normalized 2'), database open inside the cleanup, `isTakeUploadPath` before deleting, superseded runs report no output path. Evidence: 1,319 tests, tsc and eslint exit 0.
    - [x] Sol round 4: ACCEPT (B01, C01 and the Minor points resolved).
    - [x] Gate: `npm run check` 2,334 passed, 3 skipped; `npm run e2e` PASS.

## Phase S4: A draft cut appears after Stop [checkpoint: 89bc458]
_Story ref: spec.md#story-s4-a-draft-cut-appears-after-stop_

- [x] Task: Attempts, choice and pauses (pure) `4b7c6d3`
    Evidence: claude haiku; `attempts.ts`, `choose.ts`, `pauses.ts`, `draft.ts` (midpoint and boundary rules, unmarked takes by word index, D5 choice and reasons, kept extents, D7 pause trims, attempt and pause ranges, two cut-step builders for `applyDraft`); `alignTake` reports word spans; a chosen attempt without a kept span becomes skipped; `@verbal/takes` depends on `@verbal/sequence` (lockfile synced offline); 201 tests in `packages/takes`, 730 with sequence and core; tsc and eslint exit 0.
    - [ ] Files: `packages/takes/src/attempts.ts`, `packages/takes/src/choose.ts`, `packages/takes/src/pauses.ts`, `packages/takes/src/draft.ts` (all new), their tests, `packages/takes/src/index.ts`.
    - [ ] D5 midpoint and boundary rules, unmarked alignment into disjoint attempts, kept extent, tie rule; D6; D7 explicit pause times; D8 ranges in source seconds, up to two operations, empty operations omitted, pause targets resolved after the attempt cut.
    - [ ] Tests: an attempt across a transcription window boundary; a retry on each side of a boundary.
- [x] Task: The draft job after Stop `b66ac23`, `bf7b883`
    - [x] Part A, server pipeline (deepseek flash) `b66ac23`: `draft-job.ts` (normalize → register without activating → transcribe with `localOnly` → plan → `applyDraft` → delete the upload after `drafted`/`skipped`), `retryDraft` with artifact checks and `rewindTake`, one-sentence failures with `retryable`, superseded uploads, the three Sol S2 Minor points. Process: code before tests (reported); proven afterwards by 7 mutation checks (all fail when broken; three missing or masked tests added). Evidence: 1,818 tests in `packages` and `apps/web/server`; tsc and eslint exit 0.
    - [x] Part B, Studio side: open Edit, Retry, idle on failure, retry route (codex luna stopped on a provider token limit with nothing written; reassigned to opencode-go hy4 flash free).
        - [x] hy4 flash free: `use-draft` hook, retry route, take list states, Studio back to idle; 421 tests, tsc, eslint, e2e PASS.
        - [x] Review fixes (deepseek flash): `activateTakeSource` instead of re-registering media, one draft-deps factory, a machine `reason` instead of message matching, draft state persisted (schema version 4 `draft_error_code`) and read by the take list after a reload. `bf7b883`
          Evidence: Red 23 failed; 2,251 tests, tsc, eslint, e2e PASS.
    - [ ] Files: `apps/web/server/draft-job.ts` (new), `apps/web/server/draft-job.test.ts` (new), the draft retry route (`apps/web/pages/api/takes.ts` or a new route named at dispatch) and its route test, `apps/web/lib/api-client.ts` and its test, the take list control and its test, `apps/web/server/take-api.ts`, `apps/web/server/take-transcript.ts`, `apps/web/server/transcribe-service.ts`, `apps/web/server/normalize-job.ts`, `apps/web/server/project-sources.ts`, their tests, `packages/core/src/project-db.ts`, `apps/web/hooks/use-studio.ts`, `apps/web/components/StudioHost.tsx`, `apps/web/pages/index.tsx`.
    - [ ] Each step commits its artifact and `takes.draft_step` together; resume verifies artifacts; deduplicated source gives `skipped`; explicit sequence ID for the draft store API, active source unchanged; failed draft returns the Studio to idle; crash tests between every pair of steps; source-change tests during normalization, transcription and commit; `auto` detection failure stops before alignment; deterministic op IDs; draft only at the initial revision; one transaction for both operations; job identities (project, take, source); open Edit only when the originating project and source are still active; one-sentence failure per step; local engines only.
    - [ ] Sol S2 Minor points: refuse duplicate opIds inside one draft request; keep the source association on `skipped`; remove the redundant opId replay branch in `applyDraft`.
- [x] Task: Real Thai and English draft test `6377faf`
    Evidence: deepseek flash; gated `draft-job.integration.test.ts` with fixtures built at test time (`draft-fixtures.ts`): Thai (Typhoon) and English (whisper small) both `drafted`, retried beat keeps its good attempt, pause 0.30 ± 0.05 s, wrong number gets `number`, two Undos in order, a second transcription changes nothing. NFR1 (`/home/daniebo/.cache/verbal-s4/nfr1.json`; Ryzen 5 5600T, 32 GB): Thai 6.8 / 6.3 / 6.4 s, English 24.7 / 23.2 / 23.3 s, all under 30 s.
- [x] Task: Fix: Typhoon drops about 6.5 s of words after a 1.5 s pause (claude haiku) `9e829c1`
    Evidence: trigger isolated (silence followed by speech that ends the window; decoder, state and normalisation ruled out; encoder mechanism inferred, not measured); fix `typhoon-silence.ts` decodes speech regions between silences ≥ 0.5 s with 0.3 s padding; spliced recording with a 1.5 s pause 52 → 82 words (no pause 80–81); fixture filler removed, real draft test passes; NFR1 Thai transcribe 4.5–4.6 s per 120 s; 725 unit tests, gated tests pass, tsc and eslint exit 0. Watch: `capture-api` timeout and a `take-api` step race failed once under load.
    - [ ] Files: `apps/web/server/draft-job.integration.test.ts` (new); fixtures are FFmpeg splices of the S1 Thai takes and of an English local clip; one fixed 120-second Thai fixture and one fixed 120-second English fixture for NFR1.
    - [ ] Retried beat plays only its good attempt; pauses 0.3 s; two Undos; a second transcription changes nothing; NFR1: three cold runs per fixture (six in total) under the heavy lock, each within 30 s; hardware, encoding, engine, model and step times recorded.
- [x] Task: Measure - User Manual Verification 'Phase S4: A draft cut appears after Stop' (Protocol in workflow.md)
    Evidence: Sol accepted (round 4); Opus rounds 1–2 recorded before its retirement; gate below; real-engine draft test and NFR1 pass; report in the git note of the checkpoint; manual steps offered to Daniel (no gate waits on them).
    - [x] Gate: `npm run check`, `npm run e2e`; Sol acceptance (pipeline, store, Typhoon fix, and from round 3 the Studio side too: Opus retired 2026-11-29).
    - [x] Sol round 1: REJECT (planner, draft transaction, schema 4, Typhoon fix pass; lifecycle defects A01 failed takes missing from the list, A02/A05 split commits, A03 normalize commits before publish, A04 concurrent retries, A06 stale failures; A07–A12 Medium; A13 Low). Fixes: deepseek flash (A01–A12), claude haiku (A13).
    - [x] Opus round 1: REJECT (U01 Blocker: the old project's draft can open in a new project's Edit; U02–U08 Major: hidden announcements, hidden failure, no Retry pending state, wrong step word, no "Edit manually" after a registered source, detection dead end, take row at 360 px; U09–U15 Minor). Fixes: opencode-go hy4 flash free (UI); server parts stay with deepseek.
    - [x] Sol fixes A01–A12 (deepseek flash) `8acba43`: take list = database takes ∪ manifest; `recordTranscription` and `recordSkippedTake` in one transaction; normalize publishes and verifies the media before its step; `startDraft` keeps one running draft per take and upload; `failTake` checks the upload generation; stored `auto` language for the first draft; `script` and `unknown` codes; "The take needs no cuts."; stronger real-engine assertions; NFR1 timer from upload storage (Thai 6.4–6.8 s, English 25.4–26.7 s); retry route accepts only `retry` and `open`. Evidence: Red 14 failed; 131 targeted, 2,300 unit pass outside the UI worker's files; real draft and NFR1 pass.
    - [x] Sol A13 (claude haiku) `5982d77`: Typhoon window edges stay open; 186 tests; real Typhoon test unchanged (81–82 words).
    - [x] Opus fixes U01–U15 and the focus test (hy4 flash free) `fa37edf`: `rootRef` so a draft stays on its own project, sequenced announcements, named failure messages with the Takes panel opened, Retry pending state, server sentence only, "Edit take manually" beside Retry, detection retry after a language choice, wrapping take row, label-in-name, stored running drafts, one `openTakeDraft`, retry origin, job progress in the transport, status badges, focus to the mode control; `script` reason; the walkthrough expects the failed draft without a local engine. Evidence: Red 40 failed; 438 tests, tsc, eslint, e2e PASS. Risk: English NFR1 has about 3 s of headroom.
    - [x] Sol round 2: REJECT (A01–A06, A09, A11–A13 resolved; B01 corrected language lost after a failed retry, B02 a failed failure write leaves the job running, A08 partial: retryable `unknown` blocked at the uploaded step). Fixes: deepseek flash.
    - [x] Opus round 2: ACCEPT WITH FIXES (U01 Blocker resolved; V01 Script panel cannot close after a failure, V02 a new live region per announcement, V03 "Drafting…" forever after a restart; U15 wording). Fixes: hy4 flash free (UI), deepseek flash (`running` flag, wording).
    - [x] Sol round 2 server fixes and Opus server items (deepseek flash) `b438ccf`: corrected language written with the rewind, a failed failure write still completes the job, only `markers`/`detection`/`script` are refused at the uploaded step, repeated zero-operation drafts keep "The take needs no cuts.", `running` in the take list, "edit the take manually" wording, the real test checks the inserted pause and transcribes through the service, Typhoon comments. Evidence: Red 7 failed; 1,873 unit tests, real draft test, tsc and eslint pass.
    - [x] Opus round 2 UI fixes and Sol's no-cuts message (hy4 flash free) `b3f8618`: Script panel opens through an effect and closes again, one persistent live region, `running` tells a live draft from a stopped one (stopped → retryable "The draft stopped. Retry the take."), refresh stops when nothing runs, badge token, root recheck after the source read, no "Edit take manually" without a source, retry keeps `manual`/`sourceId`, job message scoped and capitalised, drafted message shown. Evidence: Red 11 failed; 448 tests, tsc, eslint, e2e PASS.
    - [x] Sol round 3 (only reviewer, both sides): REJECT. A07, A08, A10, B01, B02 and Opus's V01–V03, U15 resolved; server, planner, store and Typhoon pass. New Studio defects: C01 a failed Retry request leaves the button disabled, C02 one shared origin for all jobs, C03 activation races the creator's source choice. Fixes: deepseek flash (server-conditional activation, per-job context).
    - [x] Round 3 fixes (deepseek flash) `d53f24a`: Retry restores a usable state on a rejected request or poll; one immutable origin per job; `activateTakeSource` with `expectedActiveSourceId` refuses a changed selection (409) and the draft stays ready with "Open in Edit"; a failed source read counts as a change; the take list sends draft revisions so a zero-cut draft keeps its message. Note: `ProjectError` `conflict` now maps to HTTP 409 on every route. Evidence: Red 16 failed; 2,332 tests, tsc, eslint, e2e PASS.
    - [x] Sol round 4: ACCEPT WITH FIXES (C01–C03 resolved; 409 mapping accepted). Orchestrator fixed the Minor point `312977e`: the no-cuts message only for revisions (0, 0), not (1, 1) (Red test first).
    - [x] Gate: `npm run check` 2,502 passed, 6 skipped; `npm run e2e` PASS.

## Phase S5: Review cards for judgment calls [checkpoint: 0ee0ab2]
_Story ref: spec.md#story-s5-review-cards-for-judgment-calls_

- [x] Task: The `swap` operation `d641c33`
    Evidence: deepseek flash; `swap { restore, cut, card? }` and `cut { card? }`: one validation against one state, one normalization, history-based Undo/Redo; a carded Swap or Cut deletes the card's Keep row in the same transaction (rollback test); labels "Swap beat N" / "Cut beat N"; Red 17 failed and 12 type errors; 2,041 tests, tsc and eslint exit 0.
    - [ ] Files: `packages/sequence/src/types.ts`, `apply.ts`, `history.ts`, `validate.ts` and their tests; `apps/web/server/sequence-api.ts`, `apps/web/server/sequence-api.test.ts`, `apps/web/hooks/use-sequence.ts` and its test (if its operation contract changes), `apps/web/lib/api-client.ts` and its test.
    - [ ] Restore targets are the alternative's kept extent without its pause ranges; cut targets are the beat's kept material; both against one input state; one validation before any change; one normalization; the card identity in the payload; the Keep row deleted in the same transaction. Tests: neighbouring clips, partial removed ranges, invalid targets, exact restoration by Undo and Redo.
- [x] Task: Cards derived from the take and the sequence `53e7aa1`
    Evidence: deepseek flash; pure `cards.ts` (`deriveCards`, `rangesFingerprint`; reasons in beat order; Keep/Swap/Cut closing through Keep rows and the effective history; swap targets valid for `apply`); `review-cards.ts` rebuilds the plan from the draft transcript version; `GET`/`POST /api/takes/cards`; client `getTakeCards`, `keepCard`; the sequence Keep → manual edit → Swap → Undo → Redo gives closed, open, closed, open, closed; 1,965 tests, tsc and eslint exit 0.
    - [ ] Files: `packages/takes/src/cards.ts` (new), `packages/takes/src/cards.test.ts` (new), `packages/takes/src/index.ts`, the card route and decision rows in `apps/web/server/sequence-api.ts` and its test, `packages/core/src/project-db.ts` and its test.
    - [ ] Test Keep → manual edit → Swap → Undo → Redo. Stable identity; all reasons; Keep rows with the ranges fingerprint; Swap and Cut through the effective history; Undo reopens; a manual edit invalidates Keep; a skipped beat without recorded material offers Keep only, and a skipped beat with speech (no kept span after clamping) offers Swap or Cut; derived from the draft transcript version.
- [x] Task: The card list in the Edit view `fcc6b24`
    Evidence: hy4 flash free; `ReviewCards.tsx` and `use-review-cards.ts` in the Edit inspector (open cards first in beat order, plain reasons, Keep/Swap/Cut by button and `K`/`S`/`X` only with focus in the list, attempt picker with Play, a Decided group, the empty state, a polite live region, wraps at narrow widths); card Swap/Cut through `use-sequence.applyPrepared` (queue, save state, retry once on a stale revision, failure reloads the cards); attempt playback stops on a timer and on `timeupdate`; 483 tests, tsc, eslint, e2e PASS.
    - [ ] Files: `apps/web/components/ReviewCards.tsx` (new), its test, the Edit view and its test (named by `grep` at dispatch), `apps/web/lib/api-client.ts`.
    - [ ] Keep, Swap, Cut by button and by `K`, `S`, `X` only while focus is in the card list; play each attempt; the empty state.
- [x] Task: Measure - User Manual Verification 'Phase S5: Review cards for judgment calls' (Protocol in workflow.md)
    Evidence: Sol accepted (round 3); gate below; report in the git note of the checkpoint; manual steps offered to Daniel (no gate waits on them).
    - [x] Gate: `npm run check`, `npm run e2e`; Sol acceptance (only reviewer).
    - [x] Sol round 1: REJECT (A01 Critical: queued card ops keep stale targets; A02–A06 High: cards for the wrong source, no server card ownership check, Keep outside the queue and revision check, Swap/Cut miss restored material, Play covers part of an attempt; A07–A11 Medium). D9 now binds decisions to the reviewed revision and states the reason rule. Fixes: deepseek flash (server and pure), hy4 flash free (client).
    - [x] Round 1 fixes: server and pure (deepseek flash) `59d334b`: card ownership, script revision, drafted take, open card and the offered targets checked in the decision transaction; Keep with `sequenceId`/`expectedRevision` (409); beat material across all attempts; playback ranges; `selectedAttempt` from the history; the reason rule; a real-planner skipped beat. Client (hy4 flash free) `5757a93`: `applyPrepared` bound to the reviewed revision without retry, stale sources dropped, Keep after the queue is idle, Play over `playback`, radios keyed by the full identity, Shift rejected, the endpoint kept with the stop timer, the Decided line from `selectedAttempt`. Evidence: 1,943 server and 488 client tests, tsc, eslint, e2e PASS.
    - [x] Sol round 2: REJECT (A01, A03–A11 resolved; A02 partial: no sequence identity in the card list; B01 Swap offered with an empty restore removes the beat; B02 Swap keeps a manually restored pause). Fixes: deepseek flash (B01, B02), hy4 flash free (A02).
    - [x] Round 2 fixes: B01 and B02 (deepseek flash) `17131c0`: no Swap for an alternative without kept material; selected material excludes its pause ranges, so a restored pause is cut; 1,945 tests. A02 (hy4 flash free) `a39d5d0`: the card list depends on `sequenceId` and drops answers for another sequence; 489 tests, e2e PASS.
    - [x] Sol round 3: ACCEPT (A02, B01, B02 resolved; all 13 findings closed). Minor point added to the S6 walkthrough (rendered 360 px check).
    - [x] Gate: `npm run check` 2,603 passed, 6 skipped; `npm run e2e` PASS.

## Phase S6: Retire the manual take path [checkpoint: b50121d]
_Story ref: spec.md#story-s6-retire-the-manual-take-path_

- [x] Task: Delete Build Cut, Render Cut, the browser-only review, the paid LLM take review, the assembly route and job, and `edl.ts`
    - [ ] Files: `apps/web/hooks/use-studio.ts`, `apps/web/hooks/use-studio.test.tsx`, `apps/web/components/StudioOverlay.tsx`, `apps/web/components/StudioHost.tsx` and their affected tests, `apps/web/components/TakeReview.tsx` and its test, `apps/web/server/take-review-api.ts` and its test, `apps/web/pages/api/take-review.ts`, `apps/web/pages/api/assembly.ts`, `apps/web/server/assembly*.ts` and their tests, `packages/takes/src/edl.ts` and its test, `packages/takes/src/index.ts`, `apps/web/lib/api-client.ts` and its test, `apps/web/pages/index.tsx`, the e2e runner. UI, state, imports, routes and tests go together.
    Evidence: deepseek flash `45ed907`: 19 files removed (TakeReview, take-review API and route, assembly and assembly-job with route, take-transcript module and routes, `edl.ts`, `review.ts`), 13 changed; importer list in the report; guard test `apps/web/server/removed-modules.test.ts`; `npm run check` 2,557 passed, 6 skipped, build OK; e2e PASS. The walkthrough's Reread jump check went with the Reread control; the next task checks the jump through `N`/`R` while recording.
- [x] Task: The e2e walkthrough records against a script and counts the actions after Stop (at most 5; Thai and English as separate runs). It needs a local engine in the e2e environment, so the drafted path (Edit opens after Stop) is covered; today's walkthrough accepts the failed draft only (Opus S4 round 2). It also checks the rendered card list at 360 px (Sol S5 round 3).
    - [x] `tools/e2e/script-first.mjs` + `npm run e2e:draft` (deepseek flash, uncommitted): local engines only, fake-mic Thai and English fixtures with one retry and one wrong number; prompter jump after `N` 0.25 px; 3 actions after Stop in each language (Cut card, Export mode, Export Video); exports probed (Thai 13.85 s, English 4.42 s); `npm run check` 2,557 passed, e2e PASS.
    - [x] The 360 px check is not real: the screenshot does not show the card list and the assertion tests only x. Fix: locate the card list at 360 × 800, fix the layout if it is unreachable, assert visibility through `elementFromPoint`, add a card-list screenshot.
    - [x] Fixed `01ad9a3`: the stacked `.workspace` scroll content grew the document to 1,025 px (an empty band under the status bar); `contain: paint` on the narrow `.workspace` (CSS test Red 1 failed); the check now asserts page height 800, `scrollWidth` 360, and every card button visible with `elementFromPoint` at its centre. Screenshots `~/.cache/verbal-e2e-media/script-first-360-{th,en}{,-cards}.png` (orchestrator viewed them: card list visible). `npm run e2e:draft` PASS (3 actions after Stop each), `npm run check` 2,558 passed, e2e PASS.
- [x] Task: Measure - User Manual Verification 'Phase S6: Retire the manual take path' (Protocol in workflow.md)
    Evidence: Sol accepted S6 and the complete track in round 2. The final automated gate passed on `3a189f1`. Manual verification remains optional.
    - [x] Gate: `npm run check`, `npm run e2e`, `E2E_REQUIRE_ENGINE=1 npm run e2e:draft`; Sol acceptance of S6 and the track (only reviewer). Evidence: 2,564 tests passed, 6 skipped; both walkthroughs PASS.
    - [x] Sol round 1: ACCEPT WITH FIXES (S6-A01 Major: the walkthrough does not assert the wrong-number reason, the stored Retry marker or the kept attempt; A02 `dimmedBeatIds` left in the Teleprompter; A03 a skipped run prints PASS; A04 unused `takeTranscriptPath`). Removal, action count, local-only runs, the two-beat English fixture and `contain: paint` pass. Fixes: deepseek flash.
    - [x] Gate on `c1a8ad2` before the fixes: `npm run check` 2,557 passed, 6 skipped; `npm run e2e` PASS. The `e2e:draft` step ran on the worker's in-progress script and failed its new kept-attempt check (Thai: planned good attempt 4.91–8.67 s, kept 1.80–5.54 s); the worker must show whether this is a time-base mismatch or a product defect.
    - [x] Round 1 fixes `5807cad`: assert the number card and Retry marker; remove unused dimming and transcript helper; add required-engine mode. Replace circular calibration with independent audio alignment and speech overlap checks. Evidence: seven helper tests pass, including wrong-attempt and unrelated-clip cases. Thai and English each remove 100% of spoiled speech and keep 100% of good speech in the measured run. The English fixture now uses the actual umbrella sentence. Worker gate: 2,564 tests pass, 6 skipped; both walkthroughs PASS.
    - [x] Final gate on `3a189f1`: 2,564 tests passed, 6 skipped; `walkthrough: PASS`; `script-first: PASS (th, en)`. Thai and English each use three actions after Stop. Independent alignment gives 100% spoiled speech removed and 100% good speech kept in both runs. Both card lists fit 360 × 800 px. Exports: 13.85 s Thai, 4.32 s English. Sol round 2: ACCEPT; A01–A04 resolved, no new blockers.
