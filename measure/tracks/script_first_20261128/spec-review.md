# Spec review: Script-First Recording

## Round 1 — Sol (`openai/gpt-6.2-sol`), 2026-11-28

**Verdict:** ACCEPT WITH FIXES. 14 Major, 4 Minor. Report-only; Sol changed no files.

The orchestrator applied every finding on 2026-11-29. The table gives the place of each fix.

| Finding | Severity | Fix in `spec.md` / `plan.md` |
|---|---|---|
| SF-01 Empty cut operations | Major | D8: up to two operations; an operation without targets is omitted; S4 criteria for one and zero operations. |
| SF-02 Target resolution and atomicity | Major | D8: ranges in source seconds; pause targets resolved after the attempt cut; one transaction under the project lock; deterministic op IDs; draft only at the initial revision. |
| SF-03 Swap inverse and item IDs | Major | D9: one validation against one state, one normalization, history-based Undo and Redo; S5 swap tests. |
| SF-04 Review decision lifecycle | Major | D9: stable card identity; Keep as a row; Swap and Cut through the effective history; Undo reopens; ranges fingerprint invalidates Keep; skipped beat offers Keep only; all reasons shown. |
| SF-05 Take persistence and migration | Major | New section "Data: `project.db` schema version 3" with columns, keys and constraints; legacy takes never get a guessed source. |
| SF-06 Marker time and script identity | Major | D2: script snapshot and revision fixed at Record; linear recording-to-source map; validation against the probed duration; S3 test with differing durations. |
| SF-07 Unmarked speech and attempt boundaries | Major | D5: midpoint rule, boundary rule, unusable empty intervals, tie rule, disjoint unmarked attempts, kept extent; D2: Next on the final beat. |
| SF-08 Contradictory Thai acceptance | Major | S1: separate baseline (18/18 without D6) and final (Take A beat 5 `bungled`) fixtures. |
| SF-09 Number and name detection | Major | D3 keeps original text; D6 supported forms, cross-token expressions, missing numbers, name rule, contract table. |
| SF-10 Pause trimming vs boundary rule | Major | D7: explicit times, the boundary rule does not apply, 0.15 s kept at each edge; D9: Swap trims the restored attempt. |
| SF-11 Language resolution and paid calls | Major | D4: explicit `th`/`en` override; `auto` policy; language and engine fixed per job; local engines only; NFR4. |
| SF-12 Second transcription | Major | D8 records the input transcript version; D9 derives cards from it; S4 criterion. |
| SF-13 Failure recovery | Major | Schema `takes.upload_path` and `draft_step`; S4 criteria for failure, resume, job identities, Edit navigation. |
| SF-14 Long recordings | Minor | S4 criterion and S4 pure-task tests across a window boundary. |
| SF-15 Keyboard conflicts | Major | S3 criteria (repeat, modifiers, editable targets, duplicates, countdown, upload, Stop, clock); S5 shortcut scope; S3 plan tests. |
| SF-16 Performance measurement | Minor | NFR1: measured span, fixed 120 s fixture, three cold runs, step times, engine prerequisite. |
| SF-17 Action counting | Minor | Track acceptance: action definition, start state, separate Thai and English runs. |
| SF-18 File scope and phase integration | Major | Plan: caller enumeration before dispatch, additive contracts first, file lists per phase, migration tests, `npm run check` per phase; S6 picks removal of the paid LLM review. |

**Choices the orchestrator made where Sol left one open:** Swap restores the alternative attempt with its pauses already trimmed. A kept attempt keeps its aligned speech plus 0.15 s on each side, not its full marker interval. S6 removes the paid LLM review. `auto` means local whisper with language detection.

## Round 2

Pending: Sol confirms the fixes (report-only).
