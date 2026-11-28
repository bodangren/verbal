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

## Round 2 — Sol, 2026-11-29

**Verdict:** ACCEPT WITH FIXES. Round 1: 8 resolved, 10 partial, 0 open. New: 11 Major, 2 Minor. The new findings cover the partial items. The orchestrator applied every finding on 2026-11-29.

| Finding | Severity | Fix |
|---|---|---|
| SF2-01 Swap target contradiction (SF-03, SF-10) | Major | D9: restore targets are the alternative's kept extent without its pause ranges; cut targets are the beat's kept material. |
| SF2-02 Source identity vs deduplication (SF-05) | Major | Schema: `takes.source_id` not unique; "Deduplicated sources" rule; S4 test with identical media. |
| SF2-03 Legacy language fallback unreachable (SF-11) | Major | Schema: nullable `language`, `ProjectDb.create` stores `auto`; D4 NULL rule; S2 test. |
| SF2-04 Resume state and artifacts (SF-13) | Major | Schema `normalized_path`; transcript version set at transcription; "Step commits" rule; D8 commits `drafted` with the operations; crash tests. |
| SF2-05 Draft on inactive sources (SF-02) | Major | D8: explicit sequence ID, no source selection, active source unchanged; S4 source-change tests. |
| SF2-06 Decision precedence (SF-04) | Major | D9: a new choice supersedes earlier ones; Swap and Cut delete the Keep row in the same transaction; S5 sequence test. |
| SF2-07 Zero-operation criterion (SF-01) | Major | S4: no operation only when kept extents cover the source and no long gap exists. |
| SF2-08 Marker validation domains (SF-06) | Major | D2: validate against the recorded duration, map, then validate against the source; S3 invalid-marker tests. |
| SF2-09 No retry action | Major | S4: Studio returns to idle, take list Retry, resume without upload; plan adds the retry route, client and control. |
| SF2-10 Detection failure | Major | D4: alignment language rules; stop before alignment on no or unsupported detected language; S4 criterion. |
| SF2-11 Benchmark per language (SF-16) | Minor | NFR1: one Thai and one English fixture, three runs each, six within 30 s. |
| SF2-12 S6 direct callers (SF-18) | Major | Plan S6 adds `use-studio.ts`, its test, `StudioOverlay.tsx`, `StudioHost.tsx`. |
| SF2-13 S6 priority | Minor | S6 is Must; track acceptance requires all six stories. |

## Round 3 — Sol, 2026-11-29

**Verdict:** ACCEPT. SF2-01 to SF2-13 and the 10 partial round 1 items are resolved. No new Major finding.

The orchestrator fixed the five Minor points by default:
- Swap with an empty restore or cut list applies the other list; both empty → the card offers Keep (D9).
- Failures that a retry cannot fix (invalid markers, unsupported detected language) show "Edit manually"; a detection failure also offers to set the project language (Data).
- The take stores the resolved language, also for a NULL project language (D2).
- A zero-operation draft sets both draft revisions to the revision at draft time (Data).
- NFR3: a language-independent test needs no second fixture.

The spec review is closed.
