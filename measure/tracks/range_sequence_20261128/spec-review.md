# Spec Review: range_sequence_20261128

Author model: claude-opus-5-5
Reviewer: general, openai/gpt-6.2-sol#high
Date: 2026-11-28

## Round 1

### What this track proposes

The track replaces transcript-based edits with an ordered sequence of source ranges and gaps. A SQLite database stores immutable sources, transcript versions, sequence revisions, and edit operations. The transcript becomes a view of the sequence, and plain export uses the same sequence. Three media experiments inform this track and the next two tracks.

### How the current system works, per this spec

The application stores project information, transcripts, and edit state in separate JSON files. Transcript edits change removed word identifiers, word order, and inserted silences. The export and cleanup functions infer the media ranges from these changes. The client holds undo history in memory and saves transcript changes after a delay.

### Findings

- F1 [Blocker] spec.md D3–D4; plan.md Phase S2: Define the complete operation contracts, including range boundaries, destination positions, item identifiers, and invalid-operation behavior. Rationale: The implementer must currently decide how to apply selections across clips, sources, gaps, and repeated source ranges.
- F2 [Blocker] spec.md D6 and S2: Define how the creator selects removed words for restoration. Rationale: The projection contains only kept words. `EditWorkspace.tsx` and `TranscriptEditor.tsx` currently require removed words to remain selectable. Restoration must also preserve the original position after subsequent moves.
- F3 [Blocker] spec.md D5; plan.md Phase S3: Define Undo and Redo operation types, target selection, empty-history behavior, and behavior after a new edit follows Undo. Rationale: D4 lists neither Undo nor Redo as an operation. The database contract does not define their replay behavior.
- F4 [Blocker] spec.md D7 and Out of Scope: Define the limits of the compatibility adapter and the behavior of each affected consumer. Rationale: `TranscriptDocument` represents one source and cannot express arbitrary source ranges or leading gaps. `packages/cleanup/src/freeze.ts:freezeMaster` still infers the timeline through `buildTimeline`.
- F5 [Blocker] spec.md D8; plan.md Phase S6: Decide whether this track supports export from multiple sources. Rationale: `packages/media/src/export.ts:buildExportArgs` accepts one input path. `packages/media/src/timeline.ts:TimelineVideo` has no source identifier. The proposed sequence supports multiple sources, but the existing export contract does not.
- F6 [Blocker] spec.md D2 and S4; plan.md Phase S4: Define source creation, storage, duration, and replacement behavior for imports and recordings. Rationale: `apps/web/server/media-api.ts:createMediaApi` permits external references. Capture and take uploads also replace project media. These paths require explicit rules to preserve immutable sources.
- F7 [Blocker] plan.md Phase S3: Define the complete database schema and HTTP contract. Rationale: The plan lists table names but omits project metadata, duration, initial sequence state, constraints, schema version, and project selection in API requests.
- F8 [Blocker] plan.md Phases S3–S6: Define a migration order that keeps the application operational after each phase. Rationale: S3 stops writing JSON files before later phases replace their readers and writers. `openProject`, `summariseProject`, the transcript route, and the export route still require those files.
- F9 [Blocker] spec.md S3 and Out of Scope: Define where the cleanup freeze stores its result. Rationale: `apps/web/server/freeze-api.ts:createFreezeApi` writes `edit.json`. S3 replaces that file, but the specification defers changes to the cleanup freeze.
- F10 [Blocker] spec.md S5; plan.md Phase S5: Define the behavior of Split, batch cleanup removal, and successive edits while an operation is in progress. Rationale: `EditWorkspace.tsx` supports Split and removes multiple cleanup proposals as one undoable edit. The new operation contract does not cover these behaviors.
- F11 [Blocker] spec.md S1; plan.md Phases S1–S2: Add a contract approval step after the experiments and before S2 starts. Rationale: S1 leaves the snap rule open. The approved rule must also define partial words, equal-distance boundaries, and projection behavior after a new transcription.
- F12 [Blocker] plan.md Phases S1–S7: Name every production file and test file that each task can change. Rationale: The worker rules permit changes only to named files. Most tasks do not specify these files. S5 also omits `apps/web/pages/index.tsx`, which owns the current edit and save hooks.
- F13 [Major] plan.md Phase S3: Keep reusable project storage in the core package. Rationale: `measure/tech-stack.md` assigns project storage to `packages/core`. The existing `packages/core/src/project.ts` provides the project lifecycle functions. The proposed server location reduces reuse outside HTTP.
- F14 [Major] spec.md NFR5; plan.md Phase S2: Include Thai search behavior in the compatibility tests. Rationale: `packages/core/src/search.ts:normalise` removes Thai characters. An adapter alone cannot provide first-class Thai search.
- F15 [Major] spec.md Out of Scope: Remove support for multiple named sequences from the schema requirements. Rationale: The track requires only one sequence. Additional named sequences introduce a speculative feature.
- F16 [Major] spec.md NFR1; plan.md Phase S5: Add a performance acceptance test with a defined transcript fixture and measurement method. Rationale: No phase verifies the required operation round trip of 100 ms or less.

### Author Response

Daniel picked "Fix all 16" (2026-11-28), with three decisions: one source per export (F5), Split as a paragraph mark (F10), and the storage switch in S3 (F8).

- F1: FIX. Spec "Operation contracts" defines points, targets, each operation, item ids and every refusal.
- F2: FIX. Projection rules show removed words at their source position; `restore` takes a source range and places it after its source predecessor.
- F3: FIX. `undo` and `redo` are operations; linear history; refusal codes; a new edit clears redo.
- F4: FIX. Spec "Adapter limits" lists the limits and each consumer; freeze reads `compileSequence`.
- F5: FIX. One source per export (Daniel). Out of Scope names multi-source export.
- F6: FIX. D2 and D3 define sources for import, capture, takes and assembly, and the linked-source check.
- F7: FIX. Spec "Database schema" and "HTTP contract" are complete.
- F8: FIX. Switch in S3 (Daniel). Plan "Migration window" states which gates can fail and that `npm run check` passes after every task. `openProject` and `createProject` keep their signatures to limit the break.
- F9: FIX. Freeze stores its result in the `freezes` table.
- F10: FIX. Batch cleanup is one `cut`; the client sends operations one at a time; Split is `setParagraphBreak` (Daniel).
- F11: FIX. Plan S1 has a "Contract approval (Daniel)" task before S2.
- F12: FIX. Every task names its files, including `apps/web/pages/index.tsx` in S5.
- F13: FIX. The store is `packages/core/src/project-db.ts` on the subpath `@verbal/core/project-db`.
- F14: FIX. S2 fixes Thai search in `packages/core/src/search.ts` with tests.
- F15: FIX. One sequence per source; Out of Scope names more than one sequence per source.
- F16: FIX. S5 has a request time test with a 30-minute fixture and a stated method.

## Round 2

Reviewer: general, openai/gpt-6.2-sol#high (fresh context). Date: 2026-11-28.

### What this track proposes

The track makes an ordered sequence of source ranges and gaps the source of truth for an edit. A SQLite database stores sources, transcript versions, sequence states, and operation history. The transcript becomes a view of the sequence, and plain export uses a specified sequence revision. Three experiments inform the projection rules and the next two tracks.

### How the current system works, per this spec

The application stores project information, transcripts, and edit state in separate JSON files. Transcript edits change word order, removed word identifiers, and inserted silences. Export and cleanup infer media ranges from these changes. The client keeps undo history in memory and saves changes after a delay.

### Findings

- F1 [Blocker] spec.md Operation contracts; plan.md Phase S2: Define deterministic item identifiers after splits, merges, and moves. Define destination behavior when a move splits its own source item. Rationale: The current rules do not specify which fragments retain their original identifiers. Different implementations can produce different states from the same operations.
- F2 [Blocker] spec.md Projection rules and S2: Make the restoration rules consistent with the restoration acceptance criterion. Rationale: A cut includes media outside the selected word boundaries, but restoration uses only the word start and end times. A cut followed by restoration cannot reliably reproduce the original sequence.
- F4 [Blocker] spec.md Adapter limits; plan.md Phase S3: Define how the freeze maps each word occurrence to its position in the compiled sequence. Rationale: `packages/cleanup/src/freeze.ts:mapTimelineAnchors` matches words by source start time. It cannot reliably distinguish repeated ranges or words that cross clip boundaries under the new projection rules.
- F6 [Blocker] spec.md D2–D3; plan.md Phase S4: Define immutable storage paths and repeated-import behavior. Rationale: `apps/web/server/take-api.ts` replaces the canonical take file. `packages/media/src/import.ts:importMedia` refuses an existing destination before content deduplication can occur. Both behaviors conflict with the new source requirements.
- F7 [Blocker] spec.md Database schema and HTTP contract: Define the response for a project without an active source. Define how the store reproduces an earlier operation response after subsequent edits or transcription. Rationale: The schema permits a null active source. The operation log does not record the transcript version or complete response necessary to reproduce the stored result.
- F8 [Blocker] plan.md Migration window and Phases S3–S4: Move the necessary reader, writer, and test migrations into the storage switch. Rationale: The approved exception covers only browser verification. S3 removes the transcript PUT route, but `apps/web/server/transcript-route.test.ts` still requires successful PUT requests. The plan cannot satisfy `npm run check` after every task.
- F10 [Blocker] spec.md S5; plan.md Phase S5: Define how queued selections resolve against each acknowledged sequence state. Rationale: An earlier operation can split or remove an item named by a queued operation. Updating only the expected revision does not update these targets.
- F12 [Blocker] plan.md Phases S2–S7: Complete the permitted file lists. Include `aliases.ts`, the necessary workspace manifests, and affected regression tests. Rationale: The shared alias configuration must resolve the new core subpath. Tests such as `project-lock.test.ts`, `project-race.test.ts`, and `transcribe-api.test.ts` still depend on the replaced storage contracts.
- F17 [Blocker] spec.md S4; plan.md Phase S4: Define transcription behavior when the active source changes during a job. Rationale: `transcribe-service.ts:saveStampedTranscript` currently refuses stale results. The revised plan writes to the active source and removes the existing check, which can associate words with the wrong source.
- F18 [Blocker] spec.md D9–D10 and S6; plan.md Phase S6: Define the export request contract and frame rounding rules. Rationale: The plan does not specify how the caller selects the displayed revision. Independent rounding of many clips can also produce a cumulative duration difference greater than one frame.
- F19 [Major] spec.md Adapter limits and S7: Define the permitted differences between storyboard export and plain export during this track. Rationale: `apps/web/server/talk-ranges.ts:computeTalkItems` still calls `buildTimeline`. The adapter loses some sequence information, but S7 requires removal of the old timeline inference functions.
- F20 [Blocker] plan.md Phase S6: Name the client files and tests that connect the displayed sequence revision to plain export. Rationale: `apps/web/lib/api-client.ts` exposes storyboard export, but no plain export function. The plan changes only the plain export server route and cannot demonstrate the required user flow.

### Author Response

Daniel picked "Fix all 12, then commit" (2026-11-28), and set a standing rule: fix every reviewer gap by default, without asking each round. The author checked five claims (`transcript-route.test.ts`, `talk-ranges.ts:buildTimeline`, `mapTimelineAnchors`, `import.ts already-exists`, no plain export in `api-client.ts`); all five are correct. The Export button uses the storyboard export, so F19 and F20 share one fix.

- F1: FIX. Spec "Item identity" rules for split, merge, move, a `to` point in a split clip, and restore merges; plan S2 identity tests.
- F2: FIX. Spec "Boundary rule" uses source-time neighbours; restore uses the same rule; plan S2 test.
- F4: FIX. Adapter table: `mapTimelineAnchors` maps by view key to sequence time.
- F6: FIX. Spec D2a: hash first, reuse or copy to `assets/sources/<hash>.<ext>`, never replace; `importMedia`, `take-store.ts` added to plan S4.
- F7: FIX. HTTP contract: the empty state for no active source, `no-source`, and `replayed: true` with the current state on a retry.
- F8: FIX. Plan "Migration window": the S3 switch is one commit of four worker groups; the affected tests moved into the groups; a worker stops on a test outside its list.
- F10: FIX. Spec S5 and plan S5: the client queues intents and resolves each against the newest acknowledged state.
- F12: FIX. `aliases.ts`, `package-lock.json`, `project-lock.test.ts`, `project-race.test.ts`, `transcribe-api.test.ts`, `transcript-route.test.ts`, `api-client.test.ts` added.
- F17: FIX. Spec S4 and plan S4: the job records its source id and writes only to it, with a stated message.
- F18: FIX. Spec D9a (request carries `sequenceId` and `revision`) and D10 (cumulative frame rounding); plan S2 and S6 tests.
- F19: FIX. Adapter table: `computeTalkItems` compiles the sequence in S6; no difference is permitted.
- F20: FIX. Plan S6 task "The Export button on a revision" names `DeliverWorkspace.tsx`, `api-client.ts`, `talk-ranges.ts`, `storyboard-api.ts` and their tests.

## Accepted Risks

None. Every finding of both rounds is fixed. The workflow allows no third review round. The S1 contract approval and Sol's acceptance at each phase check the round 2 fixes.
