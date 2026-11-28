# Spec: Range Sequence Foundation

**Track:** `range_sequence_20261128`
**Type:** feature (story-shaped)
**Created:** 2026-11-28 (revised the same day after spec review round 1)
**Sources:** the two radical-rethink reports of 2026-11-27 (Fable 5.2 recommendation 1, Astra recommendation 1). Both reports chose this change as the first move.

## Overview

**Sprint goal:** An edit is an ordered sequence of source time ranges, stored as an operation log in one SQLite file per project. The transcript is a view of that sequence. Plain export compiles the same sequence.

Today an edit is a list of removed word ids, plus silences and an in-place reorder (`packages/core/src/transcript.ts`). Export then infers the intent from word times (`isReordered` and `hasWordInside` in `packages/media/src/timeline.ts`; a second `isReordered` in `packages/cleanup/src/freeze.ts`). The project state is spread over `project.json`, `transcript.json`, `edit.json` and `takes.json`. The four review rounds of 2026-11-27 traced most defects to these roots: 68 of 96 commits were `fix` commits.

This track replaces the edit model and the edit store. It does not change the look of the Edit view. It is the foundation for the next two tracks: script-first recording and one live renderer.

**Main user (Daniel, 2026-11-28):** a scripted Thai and English creator. The creator writes a script, reads it to camera, and retakes beats.

**Decisions by Daniel (2026-11-28):**
- No importer. No real project exists. The app does not open an old project folder; it shows a clear message instead.
- One source per export in this track. Multi-source export comes with script-first.
- Split stays as a paragraph mark in the view. It changes no media.
- The storage switch happens in S3, as one commit. From S3 to the end of S6, only the e2e walkthrough and the UX gate can fail. `npm run check` passes at every commit.

## Decisions

- **D1. One SQLite file per project.** The file is `project.db`, opened with `node:sqlite` (Node 24). The store lives in `packages/core/src/project-db.ts`. It is exported only on the subpath `@verbal/core/project-db`, so no client bundle imports `node:sqlite`. It replaces `project.json`, `transcript.json` and `edit.json`. `takes.json`, `storyboard.json`, `comments.json`, `assets/`, `cache/` and `exports/` stay as they are in this track.
- **D2. Sources are immutable.** A source is one media file with a content hash (SHA-256). A new media file is a new source. Each import, capture, take upload and assembly output that changes the project media creates a new source and a new sequence (D5). The project's `activeSourceId` points to the newest one. The old source, its transcripts and its sequence stay in the database.
- **D2a. Source storage.** The server computes the hash of the original file before any copy. When a source with that hash exists, the server reuses it and its sequence and copies nothing. Otherwise it copies the file to `assets/sources/<content_hash>.<ext>` and never writes to that path again. `importMedia` (`packages/media/src/import.ts`) takes this path, so a repeated import is a reuse, not an `already-exists` error. Take uploads and captures keep their own take files (`apps/web/server/take-store.ts`). When a take becomes project media, it goes through the same hash-and-copy step. No step replaces a source file.
- **D3. External sources are checked.** An external (linked) source records its size and modification time at import. Before an export and when the project opens, the server compares them. On a difference, the export is refused with "The linked media file changed on disk. Import it again." A copied source lives under `assets/` and is not checked.
- **D4. The sequence is the edit.** There is one sequence for each source. It is an ordered list of items: a clip `{kind: "clip", id, inSeconds, outSeconds}`, a gap `{kind: "gap", id, seconds}`, or a removed range `{kind: "removed", id, inSeconds, outSeconds}`. A removed range is the marker that a cut leaves in place: it plays nothing, compiles to nothing, and shows its words struck through at its position. Every clip and removed range belongs to the sequence's source. Each item has its own id. The sequence also holds `paragraphBreaks`: a sorted list of source times.
- **D4a. Coverage invariant.** Clips and removed ranges together cover the source `[0, sourceDurationSeconds]` exactly once, with no overlap. No operation in this track copies a range. (Decision 2026-11-28 after S2 acceptance round 2: findings S2-02, S2-17 and S2-18 showed that a restore without a marker cannot know where removed material belongs.)
- **D5. A new sequence has one clip.** It covers `[0, durationSeconds]` of its source, at revision 0.
- **D6. Every edit is one operation.** The operation contracts are in the section below. The server applies each operation in one transaction: it checks the expected revision, applies the operation, appends it to the log, stores the new state and increments the revision. Or it refuses the operation and changes nothing.
- **D7. The transcript is a view.** The pure function `project(sequence, transcript)` places the words of the newest transcript version. It gives the kept words in sequence order and the removed words at their source position (struck through, as today). The creator selects kept and removed words in that view.
- **D8. Read-only consumers use an adapter.** `toTranscriptDocument(projection)` gives the view in the current `TranscriptDocument` shape. Its limits and each consumer are listed below.
- **D9. Export compiles the sequence.** `compileSequence(state)` turns a sequence state into the `TimelineItem[]` that `buildExportArgs` (`packages/media/src/export.ts`) reads, for the path of the sequence's source. It infers nothing from word times. The Export button uses the storyboard export (`exportStoryboard` in `apps/web/lib/api-client.ts`), whose talk ranges come from `computeTalkItems` in `apps/web/server/talk-ranges.ts`. Both that path and `POST /api/export` compile the sequence.
- **D9a. Export request.** Each export request carries `sequenceId` and `revision`. The client sends the revision that the Edit view shows (`useSequence`). The job rebuilds `stateAt(revision)` from the log and names that revision in its result. A revision that does not exist gives 422 `unknown-revision`.
- **D10. Times.** Times are seconds, rounded to microseconds, as in `timeline.ts`. Two times are equal when they differ by less than half a microsecond, so two distinct microsecond values are never equal, and a clip of one microsecond is a valid clip. Frame rounding happens only in export. Export rounds the cumulative sequence-time boundaries to frames and derives each item's duration from two rounded boundaries. The total error is then less than one frame, for any number of items.

## Operation contracts

Every request carries `opId` (a client UUID), `sequenceId`, `expectedRevision` and one operation. A retry with an `opId` that the log already holds appends nothing. It returns 200 with the current state and `replayed: true`. It does not rebuild the first response.

**Item identity.** These rules make every replay give the same ids:
- An item that splits (a clip or a removed range) keeps its id on the left fragment. Every other new item gets `<opId>:<n>`, with `n` counting from 1 in the order of the new items in the resulting sequence.
- Two neighbouring clips whose source ranges touch merge after every operation; the merged clip keeps the id of the earlier one. Removed ranges never merge: each keeps the exact range of the cut that made it, so a restore of that cut's words gives back exactly that range (S2-02, 2026-11-28).
- A cut turns the target part of a clip into a removed range in the same place. A restore turns the target part of a removed range into a clip in the same place. Both then apply the merge rule.
- A move keeps the ids of the moved items. A target that is part of an item splits off first, with the split rule, and the moved part keeps the id of its fragment.
- A `to` point inside a clip that the move also splits refers to the clip as it is before the move. The split at `to` happens first, then the targets move.

A **point** in the sequence is `{itemId, atSeconds}` (a source time inside that clip; the clip splits there), `{itemId}` (directly before that item), or `null` (the end).

A **target** is `{itemId, inSeconds, outSeconds}` for part of a clip or of a removed range, with `inSeconds < outSeconds` inside the item bounds, or `{itemId}` for a whole gap or a whole removed range.

| Operation | Fields | Effect | Refusal (HTTP 422, code `invalid-operation`) |
|---|---|---|---|
| `cut` | `targets[]` (one or more, any order) on clips and gaps | Each clip target becomes a removed range in place; a clip that loses its middle splits around it. A gap target is deleted (a gap has no source, so it leaves no marker). Batch cleanup removal is one `cut` with many targets, so it is one undo step. | Empty list, unknown item, overlapping targets, bounds outside the item, a time range on a gap, a target on a removed range. |
| `restore` | `targets[]` (one or more) on removed ranges | One operation and one undo step for the whole selection. Each target part of a removed range becomes a clip in place, then neighbouring clips with touching source ranges merge. A restore is the exact inverse of the cut it undoes, also after moves of other material and next to gaps. | Empty list, unknown item, overlapping targets, bounds outside the item, a target on a clip or a gap. |
| `move` | `targets[]` (contiguous in sequence order), `to` (a point) | Removes the targets and inserts them at `to` in their current order. | Targets not contiguous, `to` inside the targets. |
| `insertGap` | `at` (a point), `seconds` (0 < seconds ≤ 60) | Inserts a gap at `at`. "Insert silence after a word" uses the point at the end of that word. | Seconds out of range, unknown item. |
| `setParagraphBreak` | `atSeconds` (source time), `on` (boolean) | Adds or removes a paragraph break. It changes no media. Split in the Edit view sends `on: true` at the start of the selected word. | A time outside the source. A break that is already in the requested state. |
| `undo` | none | Reverses the newest edit that is not undone. The log stores `undo` with the target's log number. | Code `nothing-to-undo` when no edit is left. |
| `redo` | none | Applies again the newest undone edit. | Code `nothing-to-redo`. A new edit after an undo clears the redo history. |

History is linear. The state is the fold of the log with these undo and redo rules. The server keeps the current state in the `sequences` row, so a request never replays the full log. Each edit stores a short label for the Undo and Redo names (for example `cut "very"`).

## Projection rules

- **Kept word.** A word is kept in a clip when its midpoint lies inside the clip. A word in two occurrences shows twice. Its view key is `<wordId>@<itemId>`.
- **Removed word.** A word whose midpoint lies inside a removed range shows struck through at that removed range's position in the view. Its view key is `<wordId>@<removedItemId>`. Words inside one removed range keep source order.
- **Boundary rule.** The boundary between two words that are next to each other in source time lies at the midpoint of the gap between them. It is never more than `DEFAULT_HANDLE_SECONDS` from either word edge. When two candidate positions are at equal distance, the earlier one wins. The rule uses source-time neighbours in the transcript, not the kept words, so it gives the same boundary before and after a cut.
- **Selection.** `resolveSelection(projection, keys)` turns selected kept words into `cut` or `move` targets with the boundary rule. Selected removed words give one `restore` operation: for each removed range, one target per run of selected words that are next to each other in source order, from the boundary before the first to the boundary after the last, clamped to the removed range. A removed word between two selected words that is not selected stays removed.
- **Paragraphs.** For each paragraph break, take the kept word with the smallest start at or after the break, in source order. Its first occurrence in the view starts a paragraph. A move does not move a paragraph start to another word.
- **Word boundaries for overlapping words.** In whole microseconds, a boundary between two words is greater than the first word's midpoint and at most the second word's midpoint, so a cut never keeps a selected word and never removes a neighbour, even when an engine gives overlapping word times. Such a microsecond always exists, because transcript words are normalised when a transcript version is stored (`normalizeWords` in `packages/sequence`): in start order, a word whose midpoint is not at least one microsecond after the previous word's midpoint (crossed, equal or nested) merges into that previous word. The merged word keeps the earlier id, takes the smaller start and the larger end, and joins the texts (no space between two Thai texts, one space otherwise). Selection refuses words that are not normalised. (Decision 2026-11-28 after S2 rounds 4 and 5: inseparable groups at selection time produced edge cases S2-21 to S2-25.)
- **A new transcript version** uses the same rules. Clips, gaps and paragraph breaks keep their source times.
- **Approved after S1 (2026-11-28).** The S1 half-word test kept these rules: the gap-midpoint boundary gave 2 half words in 20 boundaries, raw word edges gave 4 (`findings.md`, Test 2). A word that crosses a boundary follows its midpoint, and the view does not mark it in this track. Approved by the orchestrator under Daniel's "complete the track autonomously" (2026-11-28); Daniel can reverse it.

## Adapter limits (D8)

`toTranscriptDocument(projection)` gives one source only. A gap becomes a silence after the kept word before it. A gap with no kept word before it is dropped, and the adapter reports it. A second occurrence of a word gets the id `<wordId>#2` (then `#3`). `removedWordIds` holds the removed words.

| Consumer | Behavior in this track |
|---|---|
| Search (`packages/core/src/search.ts`) | Reads the adapter. `normalise` keeps Thai letters, and Thai search matches across word boundaries (NFR5). |
| Cleanup detection (`packages/cleanup/src/detect.ts`, `apps/web/server/cleanup-api.ts`) | Reads the adapter. Accepting proposals sends one `cut` with all their targets. |
| Cleanup freeze (`packages/cleanup/src/freeze.ts`, `apps/web/server/freeze-api.ts`) | Reads `compileSequence`, not `buildTimeline`. `mapTimelineAnchors` maps each kept word occurrence by its view key (`<wordId>@<itemId>`) to its sequence time, not by its source start. It stores its result in the `freezes` table, not in `edit.json`. Its `isReordered` copy is deleted. |
| Storyboard (`packages/storyboard/src/from-transcript.ts`, `apps/web/server/storyboard-api.ts`) | Reads the adapter for scenes. `storyboard.json` stays a file. |
| Storyboard export talk ranges (`apps/web/server/talk-ranges.ts`) | The storyboard export compiles the requested revision once and splits that one compiled timeline into scenes at sequence times: every playable item appears in exactly one scene, in sequence order, and leading gaps and clips without anchor words belong to the scene that holds them in sequence time (S6-01, S6-02). Every scene of every kind (talk, slide, generated) is placed by the sequence time of its first anchor word that is still in the view (kept or removed), and owns the slice from that time to the next scene's start. Scenes assemble in that sequence order, not in storyboard document order; end anchors do not cut a slice, so a move that reverses a scene's anchors cannot refuse an export. A talk scene shows its slice's video; a slide or generated scene shows its visual over its slice's audio, so no speech plays twice (S6-12, S6-14, S6-16, decision 2026-11-28). Each export path rounds its cumulative boundaries once, at its own output frame rate; at the same output frame rate, the storyboard talk ranges and the plain export items of one revision are equal (S6-03, decision 2026-11-28). |
| Library and project browser (`packages/core/src/library.ts`, `apps/web/server/fs-api.ts`) | Read `project.db` through `openProject`. A folder with `project.json` and no `project.db` shows the old-version message. |
| Takes, capture, assembly (`apps/web/server/take-api.ts`, `capture-api.ts`, `pages/api/assembly.ts`) | Keep their own files. A result that changes the project media creates a new source and sequence (D2). |

## Database schema (`project.db`)

`PRAGMA user_version = 2`, `journal_mode = WAL`, `foreign_keys = ON`. One writer per project (the existing per-project queue). Version 2 adds `operations.state_json` (2026-11-28, S3-12); `open` refuses a database whose version is not 2 with a clear message, because no real project of version 1 exists. A database that holds tables but has `user_version = 0` belongs to another program: `create` refuses it and never deletes it (S3-15).

| Table | Columns and constraints |
|---|---|
| `project` | `id` TEXT PK, `name` TEXT NOT NULL, `created_at` TEXT NOT NULL, `active_source_id` TEXT NULL FK `sources(id)`. One row only (`CHECK` on a fixed key). |
| `sources` | `id` TEXT PK (`src_` + 12 hex of the hash), `content_hash` TEXT UNIQUE NOT NULL, `path` TEXT NOT NULL (project-relative for copies, absolute for links), `mode` TEXT CHECK IN ('copy','external'), `size_bytes` INTEGER, `mtime_ms` INTEGER, `duration_seconds` REAL CHECK > 0, `has_video` INTEGER, `has_audio` INTEGER, `created_at` TEXT. |
| `transcripts` | `id` TEXT PK, `source_id` FK NOT NULL, `version` INTEGER ≥ 1, `engine` TEXT, `language` TEXT, `words_json` TEXT NOT NULL, `created_at` TEXT; UNIQUE(`source_id`, `version`). |
| `sequences` | `id` TEXT PK, `source_id` FK UNIQUE NOT NULL, `revision` INTEGER ≥ 0, `state_json` TEXT NOT NULL, `updated_at` TEXT. |
| `operations` | `seq` INTEGER PK AUTOINCREMENT, `sequence_id` FK NOT NULL, `revision` INTEGER NOT NULL (the revision after the operation), `op_id` TEXT UNIQUE NOT NULL, `kind` TEXT NOT NULL, `payload_json` TEXT NOT NULL, `target_seq` INTEGER NULL (for undo and redo), `label` TEXT, `state_json` TEXT NOT NULL (the sequence state after the operation, so undo, redo and `stateAt` read one row), `created_at` TEXT; UNIQUE(`sequence_id`, `revision`). |
| `freezes` | `id` TEXT PK, `sequence_id` FK, `revision` INTEGER, `fingerprint` TEXT, `cutlist_json` TEXT, `created_at` TEXT. |

## HTTP contract

Both routes select the project with the `root` parameter, as the current routes do (`requireAbsolutePath`). The request body limit is 256 KB.

- `GET /api/sequence?root=<abs>` → 200 `{sequenceId, sourceId, revision, items, paragraphBreaks, projection, transcriptVersion | null, undo: {label} | null, redo: {label} | null, sourceWarning: string | null}`. `sourceWarning` holds the D3 message for the view's own source (`view.sourceId`) when a linked file is missing or changed; `openProject` does not run the check. A project with no active source gives 200 with `sequenceId: null`, `sourceId: null`, `revision: 0`, empty `items`, `paragraphBreaks` and `projection`, and null `undo` and `redo`. 404 when the folder has no project. 410 with code `old-project` and the old-version message for a folder with `project.json` only.
- `POST /api/sequence/ops` with body `{root, opId, sequenceId, expectedRevision, op}` → 200 with the GET shape, plus `replayed: true` for a known `opId`. 409 `{code: "stale-revision", revision}`. 422 `{code, message}` with the codes in the operation table, or `no-source` when the project has no active source. 410 as above.
- `PUT /api/transcript` is deleted in S3. `GET /api/transcript` is deleted when its last caller moves to `GET /api/sequence` (S5).

## Stories

### Story S1: Measure the three risks first
**As a** product owner
**I want** the three largest risks measured on real media before the build starts
**So that** this track and the next two tracks rest on measured facts, not guesses

**Acceptance Criteria:**
- Given three Thai takes with planned reading errors and their script, When the aligner runs with Thai-aware tokens, Then `findings.md` records how many beats get the correct status, against the current aligner (`normalizeToken` in `packages/takes/src/align.ts` drops every Thai character).
- Given one real Thai take transcribed twice with two free, local engines or engine settings, When 20 cuts at fixed source times are projected onto each transcript, Then `findings.md` records the number of half words in each projection and proposes the final projection rules.
- Given a 10-minute 1080p source with one overlay, When one Remotion composition renders it through `renderMedia` under the heavy lock, Then `findings.md` records the render time, the peak memory, and pass or fail against two times real time and 1,500 MB.
- Given the three results, When the phase closes, Then `findings.md` states for each next track (script-first, live renderer) "go as written", "go with a change", or "stop", with the reason.
- Given the proposed projection rules, When Daniel approves them, Then this spec's Projection rules section holds the approved rules before S2 starts.

**Estimate:** M
**Priority:** Must

### Story S2: Edit a sequence of source ranges
**As a** scripted creator
**I want** cut, restore, move, insert gap and paragraph breaks to change an ordered list of source ranges
**So that** the export plays exactly the order and the cuts that I made, with no inference from word times

**Acceptance Criteria:**
- Given a sequence and an operation, When the pure `apply` function runs, Then it returns a new state or a refusal from the operation table, and it never changes the input.
- Given 1,000 random operation lists, When each list is applied, Then the sequence duration equals the sum of its clip and gap durations within one frame at 30 fps, and no clip has `outSeconds` at or before `inSeconds`.
- Given a cut of a word selection (Thai or English), When the same words are restored by their view keys, Then exactly those words are kept again and no other word changes its kept state. This holds after a move of other material between the two operations, and next to gaps.
- Given a cut of a word selection and no move between, When the same words are restored, Then the compiled timeline (`compileSequence`) equals the compiled timeline before the cut, also next to gaps and for one occurrence of a repeated range.
- Given any list of operations, When each is applied, Then clips and removed ranges cover the source exactly once (D4a).
- Given a list of edits with undo and redo between them, When the log is folded, Then the state equals the state of the same edits without the undone ones, and a new edit after an undo clears the redo history.
- Given the same source range used twice, When both occurrences are in the sequence, Then each has its own item id and view key, and a cut of one leaves the other.
- Given Thai and English fixtures, When search runs on the adapter, Then a Thai query matches across word boundaries.

**Estimate:** L
**Priority:** Must

### Story S3: Keep every edit in one project database
**As a** scripted creator
**I want** each edit saved the moment I make it, in one file per project
**So that** a crash, a reload or a second tab never loses or reorders my edits

**Acceptance Criteria:**
- Given a new project, When it is created, Then the project folder holds `project.db` and no `project.json`, `transcript.json` or `edit.json`.
- Given an operation with an expected revision that is not current, When the server receives it, Then the server answers 409 with the current revision, and the log does not change.
- Given a retried request with a known `opId`, When the server receives it, Then it appends nothing and returns the current state with `replayed: true`.
- Given a server process that is killed during a run of operations, When it starts again, Then every acknowledged operation is in the log, the stored state equals the fold of the log, and no operation is half written.
- Given several edits, When the creator reloads the page and presses Undo, Then Undo reverses the last edit, and Redo applies it again.
- Given a folder with `project.json` and no `project.db`, When the creator opens it, Then the app shows "This project was made with an older version of Verbal and cannot be opened." and changes no file.

**Estimate:** L
**Priority:** Must

### Story S4: Transcribe again and change media without losing the cut
**As a** scripted creator
**I want** to transcribe a source again, and to add new media, without damage to an existing edit
**So that** I get better words and my cuts stay where I made them

**Acceptance Criteria:**
- Given a sequence with cuts, When the source is transcribed again, Then a new transcript version is stored, the sequence and its revision do not change, and the projection shows the new words.
- Given a transcription job, When it starts, Then it records its source id. When the active source changes before the job ends, Then the job stores the version for its own source only, the active source's view does not change, and the job result says "This transcript is for media that is no longer active."
- Given an import, a capture, a take upload or an assembly output that changes the project media, When it finishes, Then a new source and a new one-clip sequence exist, `activeSourceId` points to them, and the old source keeps its transcripts and sequence.
- Given the same file imported again, When the import finishes, Then the existing source and its sequence are reused.
- Given a linked source whose size or modification time changed, When the creator exports, Then the export is refused with the D3 message.

**Estimate:** M
**Priority:** Must

### Story S5: Edit the transcript through operations
**As a** scripted creator
**I want** the transcript editor to send operations and show their saved state
**So that** I can see that each edit is safe, with no separate save step

**Acceptance Criteria:**
- Given the Edit view, When the creator cuts, restores, moves, inserts a gap or splits, Then the client sends one operation and the editor shows the projection of the new revision.
- Given several quick edits, When they are made, Then the client queues each one as an intent (the operation kind and the selected view keys), not as resolved targets. It sends the intents one at a time in order. Just before each send, it resolves the intent against the newest acknowledged state and uses that revision. An intent whose words are no longer in the view is dropped, and the editor names the dropped edit.
- Given an operation in flight, When the server acknowledges it, Then the save indicator shows "Saved". When the server refuses it, Then the editor reloads the current revision and says which edit did not apply.
- Given the Undo and Redo controls, When the creator points at one or reads its name, Then the name says which edit it reverses or applies again (for example "Undo cut 'very'"). With no history, the control is disabled.
- Given the keyboard, When the creator uses the current shortcuts and the one-tab-stop transcript, Then they behave as before.
- Given a 30-minute transcript fixture, When 50 operations run against a real `project.db`, Then the median request time (handler and projection) is 100 ms or less and the 95th percentile is 150 ms or less.

**Estimate:** L
**Priority:** Must

### Story S6: Export the sequence
**As a** scripted creator
**I want** a plain export that plays exactly the sequence revision on screen
**So that** what I edited is what I get

**Acceptance Criteria:**
- Given a sequence with a cut, a move and a gap, When it is exported, Then the output duration equals the sequence duration within one frame, and a frame-number and tone check confirms the order.
- Given the Export button in the Deliver view, When the creator exports, Then the request carries the `sequenceId` and `revision` that the Edit view shows, and the storyboard talk ranges equal the plain export ranges of that revision.
- Given an export in progress, When the creator makes another edit, Then the export finishes with the revision that it started with, and its result names that revision.
- Given a sequence of 500 items, When it is exported, Then the output duration differs from the sequence duration by less than one frame (D10).
- Given 1,000 random operation lists, When each state is compiled, Then the compiled timeline duration equals the sequence duration within one frame.
- Given the end of this phase, When the orchestrator runs `npm run check`, the UX gate and `npm run e2e`, Then all three pass.

**Estimate:** M
**Priority:** Must

### Story S7: Retire the old edit model and correct the product definition
**As a** developer
**I want** the replaced code deleted and `measure/product.md` describing the current product
**So that** no second model of "what plays" stays in the code or in the documents

**Acceptance Criteria:**
- Given the new model, When the track closes, Then `removeWord`, `removeRange`, `restoreRange`, `insertSilence`, `splitSegment` and `moveRange` in `packages/core/src/transcript.ts`, `isReordered` and `hasWordInside` in `packages/media/src/timeline.ts` and `packages/cleanup/src/freeze.ts`, `apps/web/hooks/use-auto-save.ts`, `apps/web/hooks/use-transcript-document.ts`, `packages/core/src/history.ts`, `packages/core/src/transcript-save.ts` and the `mediaRevision` checks are deleted.
- Given a replaced file that still has a caller outside this track's scope, When the track closes, Then `measure/tech-debt.md` names it and the track that removes it.
- Given `measure/product.md`, When the track closes, Then it describes a local-first web app for scripted Thai and English creators, the sequence model, and Typhoon for Thai. It names no GTK, GStreamer or V4L2 feature.

**Estimate:** S
**Priority:** Should

## Non-Functional Requirements

- **NFR1.** An operation request (handler and projection) takes 100 ms or less at the median, on the S5 fixture on this machine.
- **NFR2.** `project.db` uses WAL mode. One writer per project. Every write is one transaction.
- **NFR3.** All sequence, projection and compile logic is pure and lives in `packages/sequence`. The package imports no Node module, so the client and the server share it.
- **NFR4.** Times follow D10.
- **NFR5.** Thai is a first-class language. Every token rule, search rule and test fixture covers Thai and English.

## Acceptance Criteria (track level)

- The six Must stories meet their criteria.
- `npm run check`, the UX gate and `npm run e2e` pass through the heavy lock at the end of S6 and at the end of the track.
- A real Thai take goes through import, transcription, cut, move, gap, split, reload, undo, a second transcription and export. The exported file plays the edited order.
- Each next track (script-first, live renderer) has a "go", "change" or "stop" result in `findings.md`.
- Work is balanced across the approved worker models (`measure/lessons-learned.md`, Model Approval).

## Out of Scope

- Script-first recording and per-passage retries (next track).
- One live renderer and captions (track after that).
- A Kdenlive handoff. First, test five creators with a hand-built project.
- An importer or a converter for old projects.
- Export from more than one source. More than one sequence per source.
- A UI to switch back to an older source. The data stays in `project.db`.
- Moving the storyboard, `packages/compose`, takes and assembly onto the sequence. They use the adapter or keep their own files in this track.
- Cloud transcription calls that cost money.
