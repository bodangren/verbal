# Spec: Script-First Recording

**Track:** `script_first_20261128`
**Type:** feature (story-shaped)
**Created:** 2026-11-28
**Revised:** 2026-11-29 (Sol spec review rounds 1 and 2: SF-01 to SF-18, SF2-01 to SF2-13; see `spec-review.md`)
**Sources:** Fable 5.2 recommendation 2 ("script first: the app makes the first cut") and Astra recommendation 2 ("let the speaker replace one passage while recording"), 2026-11-27; `range_sequence_20261128/findings.md` (S1 Test 1: "go with a change"); the current-flow map of 2026-11-28 (below); Scarlet's review cards (PM, 2026-11-28).

## Overview

**Sprint goal:** The creator records against a script, retries a bad beat on the spot, and presses Stop. A draft cut then appears in the Edit view without manual steps: the best attempt of each beat, long pauses trimmed, and a review card for each judgment call. Thai and English.

**Today (map of 2026-11-28):** after Stop, every step is a manual click (open Takes, Review, optional paid LLM review, Build Cut, Render Cut, find the new source). One Record/Stop makes one take. Nothing marks a beat or a retry during a recording, and Reread only moves the prompter. The cut uses one take and ignores the review choices, which stay in browser state. `normalizeToken` (`packages/takes/src/align.ts:30-36`) drops every Thai character, `countWords` splits Thai on spaces, and the speech language is a global environment setting. Takes live in `takes.json` (`apps/web/server/take-store.ts`) and take transcripts in separate files (`take-transcript.ts`); `project.db` has no take table.

**Main user (Daniel, 2026-11-28):** a scripted Thai and English creator.

## Decisions

- **D1. One continuous recording per session.** A retry happens inside the same recording. The recording is one source (`range_sequence` D2), so the draft is a list of operations on the sequence of that source. The draft needs no new render before it plays.
- **D2. Beat markers and attempt intervals.**
  - At Record, the Studio fixes the script snapshot, its script revision (a hash of the snapshot) and the language for the take. The take stores the resolved language (`th`, `en` or `auto`), also when the project language is NULL. Beat IDs are stable only within one script revision.
  - The first marker starts beat zero, attempt one, at recording time zero. While recording, **Next** starts the next beat and **Retry** starts the current beat again. Each accepted press records `{kind, beatId, attempt, recordedSeconds}`.
  - Each marker starts a half-open attempt interval `[start, next start)`. Stop ends the final interval. Next on the final beat creates no interval.
  - Before mapping, the server validates the original marker times against `recordedDuration`: finite, strictly increasing, inside `[0, recordedDuration)`, with a valid beat ID and a valid beat transition (Next: next beat, attempt one; Retry: same beat, attempt plus one).
  - The recorded duration ends when Stop is pressed, on the same clock and at the same precision as the marker times.
  - The server then maps recording times to source times. The map is linear from `[0, recordedDuration]` onto `[0, probedDuration]` of the normalized source; results are clamped to the source. The server validates the mapped intervals against the source bounds and the time precision of the sequence (whole microseconds), when normalization gives the probed duration; a failure records a one-sentence draft error. The take stores the original recording times; a new normalization recalculates the map.
- **D3. Thai-aware tokens.** Script and take tokens come from `Intl.Segmenter` with the take language (word granularity). Each token keeps its original text and a normalized text: lower case, letters, marks and digits only. The Thai repeat mark `ๆ` repeats the previous token. A take word that is a concatenation of 2–4 consecutive script tokens, or the reverse, matches as one unit. The aligner scores these concatenations inside the alignment, not as a pass before it, and an exact one-to-one match wins a tie. The alignment also has a number step: a complete script number expression matches a take expression of the same value as one step and covers all its script tokens, so `five thousand` (two script tokens) aligns with `5000` and counts as two covered tokens. A number of a different value falls back to token matching. (A unit made before alignment was tried and lowered Take A beat 5 to 0.82, below the baseline.) A take word that holds tokens of two beats belongs to the beat that owns most of its matched tokens (the later beat on a tie), so beat ranges never overlap. A take word that is only `ๆ` repeats the last token of the previous take word. English results stay as today.
- **D4. Language per project, and the engine policy.**
  - The project stores its spoken language: `th`, `en` or `auto`. A new project starts as `auto`.
  - Explicit `th` and `en` override the environment. `th` uses Typhoon when it is installed, else local whisper with language `th`. `en` uses local whisper with language `en`.
  - `auto` is a separate policy: local whisper with language detection. When whisper is not installed and Typhoon is, `auto` uses Typhoon and records `th`.
  - Precedence of the operator mode: `VERBAL_ASR=cloud` is an explicit operator choice for manual transcription. It selects the cloud engine for every project language and passes the project language (`th` or `en`; nothing for `auto`) to it. It never applies to the automatic draft, which resolves with `localOnly` and uses local engines only. Without `VERBAL_ASR=cloud`, a manual job uses the cloud only when no local engine fits and a key exists (today's fallback).
  - Each job fixes its resolved language and engine when it starts.
  - Alignment language: for an explicit `th` or `en`, the take's requested language. For `auto`, the detected language when it is `th` or `en`. When detection returns no language or an unsupported one, the draft stops before alignment and says so; the source and its transcript stay available for manual editing.
  - A migrated version 2 project stores no language (NULL) until the creator selects one. For NULL, the resolver uses `VERBAL_ASR_LANGUAGE` when it is set, else the `auto` policy. Both `providerFor()` and `startingSource()` in `transcribe-service.ts` take the project language through one resolver.
- **D5. Attempt boundaries and the best attempt rule (deterministic, no LLM).**
  - **With markers:** each transcript word belongs to the interval that contains its midpoint. A word exactly on a boundary belongs to the later interval. An interval without speech is not a usable attempt.
  - A take whose marker list is empty or holds only the start marker is unmarked (the creator pressed neither Next nor Retry).
  - **Without markers:** the pipeline aligns the complete transcript to the script and makes disjoint attempt ranges from that alignment: one attempt per beat that the alignment finds.
  - **Kept extent:** a kept attempt keeps its aligned speech, from its first word start minus 0.15 s to its last word end plus 0.15 s, clamped to its interval. The rest of the interval (the marker press, a reaction, silence) is removed.
  - **Choice:** for each beat, the draft keeps the last usable attempt whose status is `good`. When no attempt is `good`, it keeps the usable attempt with the highest coverage and raises a card. Equal coverage selects the latest usable attempt. A beat without a usable attempt is skipped and raises a card.
- **D6. Number and name check.**
  - The number check finds complete number expressions across token boundaries and compares their numeric values. Punctuation ends an expression (`five, three` is two numbers).
  - Each script number expression counts as said only when the alignment matches it with a take expression of the same value, in order. A script number without such a match marks the attempt `bungled` with a `number` reason, even when coverage says `good`. Exchanged quantities (`5 tickets and 3 meals` read as `3 tickets and 5 meals`) are therefore a mismatch. The attempt raises a card.
  - A number-word run that does not follow one standard composition rule gives no value, and the check ignores it. This includes digit-by-digit readings, years read in separate parts (`nineteen ninety-eight`), clock forms, and malformed scales (`one thousand two million`).
  - The name check uses the original text. A script token with a capital first letter that is not the first token of its sentence is a name. A name that the attempt does not say marks the attempt `bungled` with a `name` reason. Sentence-initial capitals alone never mark a name. Thai has no name check in this release: for language `th` (or Thai script when no language is given), the check skips names, also Latin words inside a Thai script.
  - Supported number forms in this release: Arabic digits with optional thousands separators and one decimal point; Thai digits `๐`–`๙`; Thai number words from `ศูนย์` to `ล้าน` in standard composition (for example `สามพันห้าร้อย`); English number words from `zero` to `million` in standard composition (for example `five thousand two hundred`). A clock form such as `2:14` or "two fourteen" is outside this release; the check ignores a script expression that it cannot parse, and coverage alone judges it.
  - Contract table (tests use these rows):

    | Script | Spoken | Result |
    |---|---|---|
    | `ห้าพัน` | `สามพัน` | number mismatch |
    | `ห้าพัน` | `5,000` | match |
    | `๕๐๐๐` | `5000` | match |
    | `five thousand` | `three thousand` | number mismatch |
    | `five thousand` | `5000` | match |
    | `5,000` | (no number in the passage) | number mismatch |
    | `in Bangkok today` | `in Chiang Mai today` | name mismatch |
    | `Today we start` | `today we start` | match (sentence-initial capital) |
    | `at 2:14` | `at two fourteen` | no number reason (unsupported form) |

- **D7. Pause trimming.** Pause trimming uses explicit source times inside a word gap. The word-selection boundary rule (50 ms from a word edge) does not apply to these cuts. For a gap longer than 0.6 s inside a kept extent, the pipeline keeps 0.15 s at each edge and removes the middle. The remaining gap is 0.3 s within the time precision of the sequence. A pause cut never intersects a word. The values are constants.
- **D8. The draft is operations.**
  - The pipeline calculates the draft ranges in source seconds. It applies up to two ordinary `cut` operations, in this order: first the attempt cut (every rejected attempt and every stretch outside a kept extent), then the pause cut (every trimmed pause). It omits an operation with no targets.
  - The pipeline resolves the pause targets against the state after the attempt cut, because that cut can split clips and change their item IDs.
  - It commits both operations, the draft revision metadata and the `drafted` step under the project lock in one database transaction. Each operation gets its own revision and history entry. Each Undo reverses one applied operation; when both exist, the first Undo reverses the pause cut.
  - The draft store API takes an explicit sequence ID and expected revision. It reads and changes that sequence without selecting its source. Background source registration keeps the active source of the project unchanged.
  - The operation IDs are deterministic (`draft:<takeId>:attempts`, `draft:<takeId>:pauses`), so a repeated draft request never applies the cuts again. The pipeline applies the draft only when the sequence of the source is still at its initial revision. It never overwrites manual edits; a source with edits gets no draft, and the job says so.
  - The draft records its input transcript version and its first and last revisions on the take.
- **D9. Review cards.**
  - A card has a stable identity: take ID, script revision and beat ID. It shows every reason that applies: `no-good-attempt`, `number`, `name`, `two-good-attempts`, `skipped`.
  - Reason rule: `no-good-attempt`, `two-good-attempts` and `skipped` describe the beat; `number` and `name` describe the attempt that plays now (the chosen one). A good attempt has no `number` or `name` reason, so `two-good-attempts` never comes with them.
  - A card decision is bound to the sequence state the creator reviewed: the cards response carries the sequence ID and revision, and a Swap, Cut or Keep sends them back. A changed state refuses the decision (no automatic retry with old targets); the card list reloads and says "The draft changed. Check the card again."
  - The server accepts a card decision only for the take whose source owns the sequence, with the current script revision, a drafted take and an open card, checked in the decision's transaction.
  - Choices: **Keep** (accept the draft), **Swap** (use another attempt), **Cut** (remove the beat). A skipped beat without recorded material offers Keep only.
  - **Keep** stores a decision row in `project.db` with a fingerprint of the kept ranges of the beat, and changes no sequence history. **Swap** and **Cut** are sequence operations that carry the card identity in their payload; they close the card through the effective history.
  - A new review choice supersedes every earlier choice for that card. Swap and Cut delete the Keep row of the card in the same transaction as their operation. The card state follows the latest applicable review choice. Undo of a Swap or Cut reopens the card, and Redo closes it again.
  - A manual edit that changes the kept ranges of a beat makes its Keep fingerprint stale, and the card opens again. An Undo that restores the fingerprinted ranges closes it again.
  - **Swap** is one new sequence operation, `swap {restore: Target[], cut: Target[]}`. Its restore targets are the kept extent of the selected alternative attempt, without its D7 pause ranges (those stay removed). Its cut targets are the material of the beat that is kept now. Both lists refer to the input state. The operation validates both lists before it changes anything, changes the removed and kept ranges in one step, and normalizes the result once. It keeps the sequence order and the source coverage invariant. Undo and Redo use the existing saved-state history; nobody builds an inverse by exchanging the lists.
  - When a manual edit already restored the whole alternative, its restore list is empty; when a manual edit already removed the beat's kept material, its cut list is empty. Swap then applies the other list alone. When both lists are empty, the card offers Keep instead of Swap.
  - Cards come from the draft input transcript version, the saved script snapshot, the markers, the sequence history and the decision rows. A later transcription does not change them. Nothing lives only in browser state.

## Data: `project.db` schema version 3

One migration from version 2, in place, in one transaction. Other versions are refused as today. The migration never deletes or changes legacy files (`takes.json`, take media, take transcripts).

```sql
ALTER TABLE project ADD COLUMN language TEXT
  CHECK (language IN ('th', 'en', 'auto'));         -- NULL for a migrated project; ProjectDb.create stores 'auto'

CREATE TABLE takes (
  id TEXT PRIMARY KEY,
  source_id TEXT REFERENCES sources(id),             -- NULL until registration; not unique (sources deduplicate)
  upload_path TEXT NOT NULL,                         -- the raw upload, kept until the draft step is 'drafted' or 'skipped'
  normalized_path TEXT,                              -- set when normalization completes
  script_json TEXT NOT NULL,                         -- the script snapshot: [{beatId, text}]
  script_revision TEXT NOT NULL,                     -- sha256 of script_json
  language TEXT NOT NULL CHECK (language IN ('th', 'en', 'auto')),
  recorded_seconds REAL NOT NULL CHECK (recorded_seconds > 0),
  draft_step TEXT NOT NULL CHECK (draft_step IN
    ('uploaded', 'normalized', 'registered', 'transcribed', 'drafted', 'skipped')),
  draft_error TEXT,                                  -- the failed step's sentence, NULL when none
  draft_transcript_version INTEGER,                  -- the exact input transcript, set when transcription completes
  draft_first_revision INTEGER,
  draft_last_revision INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE take_markers (
  take_id TEXT NOT NULL REFERENCES takes(id),
  seq INTEGER NOT NULL CHECK (seq >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('start', 'next', 'retry')),
  beat_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  recorded_seconds REAL NOT NULL CHECK (recorded_seconds >= 0),
  PRIMARY KEY (take_id, seq)
);

CREATE TABLE review_decisions (
  take_id TEXT NOT NULL REFERENCES takes(id),
  script_revision TEXT NOT NULL,
  beat_id TEXT NOT NULL,
  choice TEXT NOT NULL CHECK (choice IN ('keep')),   -- Swap and Cut live in the operations table
  ranges_fingerprint TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (take_id, script_revision, beat_id)
);
```

**Upload retention.** The raw upload stays on disk after normalization, whether it succeeds or fails, so a retry can start again from it. The draft job deletes it after the take reaches `drafted` or `skipped`. The take, its markers (or its refusal reason) commit in one transaction, after the upload file is in place.

**Step commits.** Each completed step commits its artifact (normalized path, source ID, transcript version) and its `draft_step` value in one transaction. A retry verifies the stored artifact (the file exists, the source and transcript rows exist) before it continues from the next step; an artifact that fails the check sends the job back to the step that makes it.

**Zero-operation drafts.** A draft without operations sets `draft_first_revision` and `draft_last_revision` to the revision at draft time, and `draft_step` to `drafted`.

**Failures that a retry cannot fix.** Invalid stored markers and an unsupported detected language fail again on every retry. For these, the take list shows the reason and "Edit manually" instead of Retry. For a detection failure, the take list also offers to set the project language; a Retry after that uses the new language.

**Deduplicated sources.** Source registration reuses a source when the content hash matches (`project-sources.ts`). When the reused source already belongs to another take, the new take stores that source, its draft step becomes `skipped`, and the job reports the reused source. The existing draft stays the authority for that sequence, and the job makes no sequence change.

**Schema version 4 (2026-11-29).** `ALTER TABLE takes ADD COLUMN draft_error_code TEXT` stores the machine reason of a failed draft step next to `draft_error`, so the take list keeps "Retry" or "Edit manually" (markers and detection failures are not retryable) after a reload. One migration from version 3 in place; a version 2 file migrates through 3 to 4.

Legacy take entries in `takes.json` without a verified source association stay legacy entries: readable, listed, never given a guessed `source_id`. Opening a migrated project creates no draft and does not change its sequence.

## Stories

### Story S1: Align Thai and English scripts correctly
**As a** scripted Thai creator
**I want** the aligner to understand Thai text
**So that** beat statuses are right for Thai takes

**Acceptance Criteria:** (beat numbers count from zero, as in `range_sequence_20261128/findings.md`)
- Given the S1 Thai takes of `range_sequence_20261128` (`/home/daniebo/.cache/verbal-s1/thai/`) and the baseline fixture, When the aligner runs with language `th` and without the D6 check, Then all 18 beat statuses match the original Test 1 table.
- Given the same takes and the final fixture, When the aligner runs with the D6 check, Then Take A beat 5 is `bungled` with a `number` reason, and the other 17 statuses do not change.
- Given Take B beat 3 (Typhoon wrote "เชียง ใหม่" and "เล็ก เล็ก"), When it aligns, Then its coverage is at least 0.95.
- Given every row of the D6 contract table, When the check runs, Then it gives the result in the table.
- Given English fixtures, When they align, Then every existing English alignment test still passes.
- Given a Thai script line, When beats are split and words counted, Then word counts use Thai segmentation, and the prompter jump lands on the first word of the beat.

**Estimate:** M
**Priority:** Must

### Story S2: Store the spoken language per project
**As a** creator
**I want** to set the language of my project once
**So that** transcription and alignment use it without environment settings

**Acceptance Criteria:**
- Given a new project, When it is created, Then its language is `auto` (stored), and the Studio and the Ingest view let the creator choose Thai, English or automatic.
- Given a project language `th`, When a take or the project media is transcribed, Then the request uses Thai (Typhoon when installed) without `VERBAL_ASR_LANGUAGE`; `en` and `auto` follow D4.
- Given a migrated project with no stored language, When it is transcribed, Then the resolver uses `VERBAL_ASR_LANGUAGE` when set, else the `auto` policy; a project with an explicit `auto` ignores `VERBAL_ASR_LANGUAGE`.
- Given a populated version 2 database, When it opens, Then it migrates to version 3 in place, and its source IDs, transcript versions, sequence revisions and operation history do not change. A second open does not migrate again.
- Given a migration that fails part way, When it fails, Then the transaction rolls back and the file stays a valid version 2 database.
- Given a database of another version, When it opens, Then it is refused as today.
- Given legacy take files, When the project migrates, Then they stay on disk unchanged and stay readable.

**Estimate:** S
**Priority:** Must

### Story S3: Retry a beat while recording
**As a** scripted creator
**I want** to press Retry when I spoil a beat and keep reading
**So that** I fix mistakes on the spot instead of recording a new take

**Acceptance Criteria:**
- Given a recording, When the creator presses Next or Retry (button, or the keys `N` and `R`), Then one marker is recorded and the prompter moves to the next beat or back to the start of the current beat. The marker list and the prompter clock change together, so the next clock tick does not reverse a Retry jump.
- Given key repeat, a modified key (Ctrl, Alt, Meta), or a key press in an editable control, When it arrives, Then no marker is recorded.
- Given a press that would make a zero-length attempt (rapid duplicate input), When it arrives, Then it is ignored.
- Given the countdown, the upload, or the moment after Stop, When the creator presses Next or Retry, Then no marker is recorded.
- Given Stop, When the take uploads, Then the take, its script snapshot, its language and its markers are stored in `project.db` (schema version 3).
- Given a recording whose reported duration differs from its probed duration, When the server maps the markers, Then the source times follow the D2 map and stay inside the source.
- Given markers with an unknown beat ID, a wrong attempt number, a time that does not increase, or a time at or after Stop, When the take uploads, Then the server refuses the markers with a one-sentence reason and keeps the upload for retry.
- Given a recording without any marker press, When it is processed, Then the attempts come from the alignment of the complete transcript (D5), and no two attempts overlap.
- Given the keyboard, When the Studio is open, Then Next and Retry are reachable, a live region announces each press, and focus stays on Stop.

**Estimate:** M
**Priority:** Must

### Story S4: A draft cut appears after Stop
**As a** scripted creator
**I want** the app to make the first cut as soon as I stop recording
**So that** I start editing from a draft, not from raw footage

**Acceptance Criteria:**
- Given Stop, When the take is uploaded, Then one job runs without clicks: normalize → register source → transcribe (project language, local engine) → align each attempt → choose attempts (D5, D6) → trim pauses (D7) → apply the draft operations (D8). The Studio then opens the source of the take in the Edit view at the draft revision.
- Given the job, When it starts, Then it records its project, take and source identities, and it applies operations only to that source, never to whichever source is active.
- Given a completed job, When the creator has changed project or source meanwhile, Then the Studio does not open Edit; the take list shows the draft as ready. The Studio selects the take source only when the originating project and source selection are unchanged.
- Given a source change by the creator during normalization, transcription or the draft commit, When the job continues, Then it changes only its own sequence and leaves the active source as the creator chose it.
- Given two takes with identical normalized media, When the second registers, Then it reuses the source, its draft is `skipped`, and the sequence does not change.
- Given a Thai recording with one retried beat and one wrong number, When the draft is ready, Then the retried beat plays only its good attempt, the spoiled attempt is a removed range, long pauses are 0.3 s, and the wrong-number beat has a review card.
- Given a draft with both operations, When the creator presses Undo once, Then only the pause trimming is reversed; a second Undo reverses the attempt choices. Given a draft with one operation, Then one Undo reverses it.
- Given a recording whose kept extents cover the complete source and contain no gap longer than 0.6 s, When the draft runs, Then it applies no operation, and the job reports that the take needs no cuts.
- Given a repeated draft request for the same take, When it runs, Then it applies nothing again.
- Given a source with manual edits, When a draft request arrives, Then the draft is not applied and the job says why.
- Given another transcription after the draft, When it finishes, Then the draft, its review decisions and the sequence revision do not change; the Edit view shows the new words through the existing projection rules.
- Given a recording longer than one transcription window, When it is transcribed, Then the pipeline aligns the merged words in absolute source time, and an attempt that crosses a window boundary stays one attempt (tests cover a retry on each side of a boundary).
- Given a normalization failure, When it happens, Then the uploaded recording stays on disk for retry. Given a failure after source registration, Then the registered source and the last valid sequence stay usable for manual editing.
- Given a failed draft, When it fails, Then the Studio returns to its idle state, and the take list shows the failed step and a Retry action.
- Given Retry on a failed take, When the creator presses it, Then a new job starts for the existing take ID, verifies the stored artifacts, and resumes from the last completed step without another upload, duplicate sources or duplicate operations.
- Given a crash between any two steps (including between the draft commit and the next write), When the job resumes, Then the stored step and its artifacts agree, and the result equals an uninterrupted run.
- Given a failed step, When the job reports it, Then the report names the step in one sentence and gives the next step.
- Given `auto` and a detection result with no language or an unsupported language, When the job reaches alignment, Then the draft stops, says why, and the source and transcript stay available for manual editing.
- Given no local engine for the take language, When the job reaches transcription, Then it reports the problem and leaves the source available for editing. The automatic draft never makes a paid cloud call.

**Estimate:** L
**Priority:** Must

### Story S5: Review cards for judgment calls
**As a** scripted creator
**I want** a short list of cards for the beats that need my decision
**So that** I check only the doubtful beats

**Acceptance Criteria:**
- Given a draft, When the Edit view opens, Then a card list shows one card per beat that has a reason (D9), in beat order, with every reason that applies. A beat with one clear good attempt has no card.
- Given a card, When the creator chooses Keep, Swap or Cut (buttons, or the keys `K`, `S` and `X` while focus is in the card list), Then the choice is applied (D9), the card closes, and it stays closed after a reload.
- Given a Swap or Cut, When the creator presses Undo, Then the card opens again; Redo closes it.
- Given a Keep decision, When a manual edit later changes the kept ranges of that beat, Then the card opens again.
- Given the sequence Keep → manual edit → Swap → Undo → Redo on one card, When each step runs, Then the card is closed, open, closed, open, closed; the Swap deleted the Keep row, so Undo does not bring the old Keep back.
- Given Swap with two or more other attempts, When it is chosen, Then the creator picks the attempt; each attempt plays from the card.
- Given a skipped beat without recorded material, When its card shows, Then it offers Keep only.
- Given the card shortcuts, When focus is in the transcript, a text field or a modal, Then `K`, `S` and `X` do nothing in the card list.
- Given no cards, When the draft opens, Then the list says the draft needs no decisions.
- Given `swap` tests, When they run, Then they cover neighbouring clips, partial removed ranges, invalid targets, and exact state restoration by Undo and Redo.

**Estimate:** M
**Priority:** Must

### Story S6: Retire the manual take path
**As a** developer
**I want** the manual Build Cut, Render Cut, browser-only review and paid LLM review removed
**So that** one path makes the cut

**Acceptance Criteria:**
- Given the draft pipeline, When the track closes, Then Build Cut, Render Cut, the browser-only take-review status menu and proposal handlers, the assembly route and job (`apps/web/pages/api/assembly.ts`, `apps/web/server/assembly*.ts`), and the paid LLM take review (`take-review-api.ts`, its routes) are deleted, together with their UI, state, imports and tests. `packages/takes/src/edl.ts` and other unused exports are deleted.
- Given the deletions, When `npm run check` runs, Then no remaining code imports a deleted module.

**Estimate:** S
**Priority:** Must

## Non-Functional Requirements

- **NFR1. Draft time.** Measure wall time from completed upload storage until the final draft revision is available, including normalization, transcription, alignment and database writes. Use one fixed 120-second Thai fixture and one fixed 120-second English fixture. Run three cold jobs for each fixture under the heavy lock; each of the six jobs finishes within 30 s. Record the hardware, the fixture encoding (resolution, frame rate, codecs), the engine, the model and each step time. Prerequisite: local whisper (`ggml-small.bin`) for English and Typhoon for Thai are installed; a skipped benchmark is not a pass.
- **NFR2.** All attempt, token, number, pause and card logic is pure and lives in `packages/takes`; it imports no Node module.
- **NFR5. Alignment size.** One alignment pass accepts at most 25,000,000 score cells (script units × take units, about 5,000 × 5,000). A larger input is refused with one sentence, and the draft pipeline aligns per attempt or per marker interval, which stays far below the limit.
- **NFR3.** Thai and English fixtures in every test of S1, S3, S4 and S5. Fixtures come from the `range_sequence` S1 Thai takes and FFmpeg splices of them, plus a local English clip. A test whose logic does not depend on language (for example, Swap target validation) needs no second fixture. No new paid speech generation.
- **NFR4.** No paid cloud call in this track's paths. The automatic draft uses local engines only (D4).

## Acceptance Criteria (track level)

- All six stories meet their criteria; `npm run check`, the UX gate and `npm run e2e` pass.
- A Thai recording and an English recording, each with one retry and one wrong number, go from Record to an exported draft with at most 5 user actions after Stop. An action is each intentional click, key press or control selection after Stop. Automatic transitions, background jobs and waiting do not count. The test starts with configured output settings, resolves the required review card, and completes the export. Thai and English are separate e2e runs.
- Sol (`openai/gpt-6.2-sol`) accepts every phase: the store, the server, the pipeline, the Studio and the cards (one reviewer per round; Daniel, 2026-11-29).

## Out of Scope

- Separate recordings combined into one cut (multi-source sequences).
- LLM-chosen attempts and LLM review cards.
- A one-screen redesign of Ingest, Edit and Deliver.
- The live renderer and captions.
- A Thai name check and clock-form numbers.
