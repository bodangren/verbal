# Spec: Script-First Recording

**Track:** `script_first_20261128`
**Type:** feature (story-shaped)
**Created:** 2026-11-28
**Sources:** Fable 5.2 recommendation 2 ("script first: the app makes the first cut") and Astra recommendation 2 ("let the speaker replace one passage while recording"), 2026-11-27; `range_sequence_20261128/findings.md` (S1 Test 1: "go with a change"); the current-flow map of 2026-11-28 (below); Scarlet's review cards (PM, 2026-11-28).

## Overview

**Sprint goal:** The creator records against a script, retries a bad beat on the spot, presses Stop, and a draft cut appears in the Edit view without manual steps: the best attempt of each beat, long pauses trimmed, and a review card for each judgment call. Thai and English.

**Today (map of 2026-11-28):** after Stop, every step is a manual click (open Takes, Review, optional paid LLM review, Build Cut, Render Cut, find the new source). One Record/Stop makes one take; nothing marks a beat or a retry during a recording, and Reread only moves the prompter. The cut uses one take and ignores the review choices, which stay in browser state. `normalizeToken` (`packages/takes/src/align.ts:30-36`) drops every Thai character, `countWords` splits Thai on spaces, and the speech language is a global environment setting.

**Main user (Daniel, 2026-11-28):** a scripted Thai and English creator.

## Decisions

- **D1. One continuous recording per session.** A retry happens inside the same recording. The recording is one source (`range_sequence` D2), so the draft is a list of operations on that source's sequence. No new render is needed to see or play the draft.
- **D2. Beat markers.** While recording, the creator presses **Next** (the next beat starts) or **Retry** (the current beat starts again). Each press records `{beatId, attempt, atSeconds}` against the recording's media time. The marker list is stored with the take.
- **D3. Thai-aware tokens.** Script and take tokens come from `Intl.Segmenter` with the language of the project (word granularity), lower case, letters, marks and digits only; the Thai repeat mark `ๆ` repeats the previous token; a take word that is a concatenation of consecutive script tokens, or the reverse, matches as one unit. English behavior stays as today.
- **D4. Language per project.** The project stores its spoken language (`th`, `en` or `auto`). Transcription and tokenizing use it. The environment variable stays as a fallback only.
- **D5. Best attempt rule (deterministic, no LLM).** For each beat, the draft keeps the LAST attempt whose status is `good`; when no attempt is good, it keeps the attempt with the highest coverage and raises a review card. A beat with no attempt is skipped and raises a card.
- **D6. Number and name check.** A script token that is a number (digits or a number word in Thai or English) or a capitalised name, and that the attempt says differently, marks the attempt `bungled` even when the coverage rule says `good`, and raises a review card.
- **D7. Pause trimming.** Inside a kept attempt, a gap between two words longer than 0.6 s is cut to 0.3 s (one `cut` per gap, centred, with the boundary rule). The values are constants.
- **D8. The draft is operations.** The draft pipeline sends ordinary `cut` operations through the store, so Undo, reload and export work as for any edit. The draft is exactly two operations: first one `cut` whose targets are every rejected attempt and every stretch outside an attempt, then one `cut` whose targets are every trimmed pause. Undo therefore removes the pause trimming alone first.
- **D9. Review cards.** A card names a beat, the reason (no good attempt, wrong number or name, two good attempts, skipped), and its choices: **Keep** (accept the draft), **Swap** (use another attempt), **Cut** (remove the beat). Swap is one new sequence operation, `swap {restore: Target[], cut: Target[]}`, applied as one undo step; its inverse swaps the two lists. Keep is stored as a decision row in `project.db` (no media change), so the card stays closed after a reload. Cards are derived from the take's markers, its alignment, the sequence and the decision rows, so nothing lives only in browser state.

## Stories

### Story S1: Align Thai and English scripts correctly
**As a** scripted Thai creator
**I want** the aligner to understand Thai text
**So that** beat statuses are right for Thai takes

**Acceptance Criteria:**
- Given the S1 Thai takes of `range_sequence_20261128` (`/home/daniebo/.cache/verbal-s1/thai/`), When the aligner runs with the project language `th`, Then all 18 beat statuses match the expected statuses (Test 1 table).
- Given Take B beat 3 (Typhoon wrote "เชียง ใหม่" and "เล็ก เล็ก"), When it aligns, Then its coverage is at least 0.95.
- Given a Thai beat with a wrong number word, When it aligns, Then the attempt is `bungled` and a number reason is recorded (D6); the same for an English number and a capitalised name.
- Given English fixtures, When they align, Then every existing English alignment test still passes.
- Given a Thai script line, When beats are split and words counted, Then word counts use Thai segmentation and the prompter jump lands on the beat's first word.

**Estimate:** M
**Priority:** Must

### Story S2: Store the spoken language per project
**As a** creator
**I want** to set my project's language once
**So that** transcription and alignment use it without environment settings

**Acceptance Criteria:**
- Given a new project, When it is created, Then its language is `auto`; the Studio and the Ingest view let the creator choose Thai, English or automatic.
- Given a project language `th`, When a take or the project media is transcribed, Then the request uses Thai (Typhoon when installed) without `VERBAL_ASR_LANGUAGE`.
- Given the project database, When the language is saved, Then it persists. `project.db` schema version 3 adds the project language, the take markers and the card decision rows in one migration; a version 2 file upgrades in place on open, and other versions are refused as today.

**Estimate:** S
**Priority:** Must

### Story S3: Retry a beat while recording
**As a** scripted creator
**I want** to press Retry when I spoil a beat and keep reading
**So that** I fix mistakes on the spot instead of recording a new take

**Acceptance Criteria:**
- Given a recording, When the creator presses Next or Retry (button or keyboard: `N` / `R`, and the space bar is not used), Then a marker `{beatId, attempt, atSeconds}` is recorded at the media time and the prompter moves to the next beat or back to the start of the current beat.
- Given Stop, When the take uploads, Then its markers are stored with the take and the take's source carries them for the draft.
- Given a recording without any marker press, When it is processed, Then the draft treats the whole take as one attempt of every beat (today's behavior).
- Given the keyboard, When the Studio is open, Then Next and Retry are reachable, announced in a live region, and do not steal focus from Stop.

**Estimate:** M
**Priority:** Must

### Story S4: A draft cut appears after Stop
**As a** scripted creator
**I want** the app to make the first cut as soon as I stop recording
**So that** I start editing from a draft, not from raw footage

**Acceptance Criteria:**
- Given Stop, When the take is uploaded, Then one job runs without clicks: normalize → register source → transcribe (project language) → align each attempt → choose attempts (D5, D6) → trim pauses (D7) → send the draft operations (D8) → open the take's source in the Edit view at the draft revision.
- Given a Thai recording with one retried beat and one wrong number, When the draft is ready, Then the retried beat plays only its good attempt, the spoiled attempt is a removed range, long pauses are 0.3 s, and the wrong-number beat has a review card.
- Given the draft, When the creator presses Undo once, Then only the pause trimming is reversed; a second Undo reverses the attempt choices.
- Given a 2-minute recording on this machine, When Stop is pressed, Then the draft is ready within 30 s after the upload ends (Typhoon or whisper-small).
- Given the job, When a step fails, Then the job reports which step failed in one sentence with a next step, and the take and its source stay usable for manual editing.

**Estimate:** L
**Priority:** Must

### Story S5: Review cards for judgment calls
**As a** scripted creator
**I want** a short list of cards for the beats that need my decision
**So that** I check only the doubtful beats

**Acceptance Criteria:**
- Given a draft, When the Edit view opens, Then a card list shows one card per beat with a reason (D9), in beat order, and no card for a beat with one clear good attempt.
- Given a card, When the creator chooses Keep, Swap or Cut (buttons or keys `K`, `S`, `X`), Then the choice is applied as operations, the card closes, and the choice survives a reload (cards are derived from the sequence).
- Given Swap with two or more other attempts, When it is chosen, Then the creator picks the attempt; each attempt can be played from the card.
- Given no cards, When the draft opens, Then the list says the draft needs no decisions.

**Estimate:** M
**Priority:** Must

### Story S6: Retire the manual take path
**As a** developer
**I want** the manual Build Cut, Render Cut and browser-only review removed
**So that** one path makes the cut

**Acceptance Criteria:**
- Given the draft pipeline, When the track closes, Then Build Cut, Render Cut, the take-review status menu that lives only in browser state, and the assembly route and job (`apps/web/pages/api/assembly.ts`, `apps/web/server/assembly*.ts`) are deleted or have no caller; `packages/takes/src/edl.ts` is deleted if unused.
- Given the paid LLM review, When the track closes, Then it is either removed or adds review cards behind its existing cost preview and confirmation; it never changes the sequence without a card choice.

**Estimate:** S
**Priority:** Should

## Non-Functional Requirements

- **NFR1.** Draft ready within 30 s after upload for a 2-minute recording (S4).
- **NFR2.** All attempt, token, number and pause logic is pure and lives in `packages/takes`; it imports no Node module.
- **NFR3.** Thai and English fixtures in every test of S1, S3, S4, S5. Fixtures come from the `range_sequence` S1 Thai takes and FFmpeg splices of them (no new paid speech generation).
- **NFR4.** No paid cloud call without the existing cost preview and confirmation.

## Acceptance Criteria (track level)

- The five Must stories meet their criteria; `npm run check`, the UX gate and `npm run e2e` pass.
- A Thai recording and an English recording, each with one retry and one wrong number, go from Record to an exported draft with at most 5 user actions after Stop (counted in the e2e run).
- Sol accepts the server and pipeline; Opus accepts the Studio and the cards.

## Out of Scope

- Separate recordings combined into one cut (multi-source sequences).
- LLM-chosen attempts.
- A one-screen redesign of Ingest, Edit and Deliver.
- The live renderer and captions.
