# Plan: Voice Clone Preview and Punch-In

**Status:** IN PROGRESS (Phase V1)
**Created:** 2026-11-29
**Revised:** 2026-11-30 (Sol rounds 1 and 2 applied; see `spec-review.md`)
**Spec:** [spec.md](./spec.md)
**Check command:** inner loop `npx vitest run --changed HEAD~1` (or `--since-last-run`); every phase ends with the full `npm run check` through the heavy lock; the UX gate and `npm run e2e` at V5 (orchestrator).

---

## Worker rules (every task)

The worker and model rules of `script_first_20261128/plan.md` apply. In addition:
- No live MiniMax call from any worker. Tests use the fake speech provider.
- Review and acceptance run on `openai/gpt-6.2-sol` only, one reviewer per round.
- Before each dispatch, the orchestrator confirms the files, direct callers and tests below and adds any new caller to the task.
- A task adds a new item kind or a new schema field only with every consumer in the same phase. Old operations, exports and playback must pass at each phase boundary.
- No implementation starts before Sol accepts the revised spec (V0).

## Phase map

| Phase | Spec story |
|---|---|
| V0 | Spec review |
| V1 | Story V1 (provider, quote, cache) |
| V2 | Story V2 (anchors, context) |
| V3 | Story V2 (preview, animatic, export) |
| V4 | Story V3 (punch-in, generated item, cover, sound match) |
| V5 | All stories (offline acceptance) |

## Data ownership

- `packages/ai`: the speech provider contract, the MiniMax adapter and its parser. No storage.
- `packages/core`: schema 5 tables, migrations and the `ProjectDb` accessors. It also stores `editor_scripts`. No pricing or HTTP.
- `apps/web/server/script-api.ts`: saves the editor script row and `script.md` under the project lock.
- `apps/web/server/speech-store.ts`: request keys, batch quotes and parts, confirmations, pricing reads, publication and the byte check.
- `apps/web/server/speech-job.ts`, `preview-job.ts`, `hear-job.ts`: job lifecycles. They call the store and the provider.
- `packages/sequence`: the `generated` item, `punchIn`, validation and compilation. No file paths.
- `packages/storyboard`: schema 2 anchors and parsing. No transcript lookup.
- `apps/web/server/anchor-resolve.ts`: token and word resolution over one media context.
- `apps/web/server/storyboard-api.ts`: the single context read for preview, export, resolve and look.

---

## Phase V0: Spec review

- [x] Task: Independent spec review, fix every finding (Sol). Evidence: Sol ACCEPT on `65aff34`; all 14 findings closed.
    - [x] Sol round 1 (baseline `290fb0a`, `runs/voice_clone_20261129/spec-review-290fb0a.json`) rejected the spec with F1–F14. Report-only; no files changed by Sol.
    - [x] Orchestrator applied every F1–F14 finding to `spec.md` and this plan on 2026-11-30; the mapping is in `spec-review.md`.
    - [x] Second pass on 2026-11-30 removed the quote/provider/preview/anchor/generated/card contradictions. The corrections table is in `spec-review.md`.
    - [x] Sol round 2 (baseline `001d995`) rejected the spec with F1, F3–F7 and F9–F11; F2, F8 and F12–F14 closed. The orchestrator applied the nine fixes; the mapping is in `spec-review.md`.
    - [x] Sol round 3 on `f88e3d0`: REJECT. F3–F5, F7, F9 and F10 resolved. F1, F6 and F11 partial; the parent corrected the remaining contract details (confirmed amounts, frame count and Hear/Insert preconditions).
    - [x] Sol round 4 on `65aff34`: ACCEPT. F1, F6 and F11 resolved. Evidence: `measure/runs/voice_clone_20261129/spec-review-65aff34.json`.
    - Gate: V1-1 runs before V1-2, V1-3 and V1-4. If the documented-shape parser cannot produce valid words and times for both languages, the track stops and records a new decision before any storage work.

---

## Phase V1: Speech provider, schema 5 and the paid-call gate [checkpoint: abfca89]
_Story ref: spec.md#story-v1-a-speech-provider-with-quote-cost-and-cache_

- [x] Task V1-1: `SpeechProvider` contract, MiniMax adapter and offline timing proof. `35a52b6`. Evidence: 52 speech tests, 238 AI package tests pass; typecheck, lint, formatting pass. Synthetic documented-shape English and Thai MP3 aggregates decode to PCM 44.1 kHz mono WAV (1.2 s and 1.5 s). Global word order, every word duration and usage validation have regression tests. No live provider calls; no product route is wired. The documented-shape gate passes; actual provider verification remains deferred.
    - Files: `packages/ai/src/speech.ts` (contract, adapter, parser), `packages/ai/src/speech.test.ts`, `packages/ai/src/speech/__fixtures__/th-final.json`, `en-final.json`, `th.wav`, `en.wav`, `packages/ai/src/index.ts`.
    - Callers: `packages/ai/src/index.ts` (exports), `apps/web/server/speech-store.ts` (V1-3), `apps/web/server/speech-job.ts` (V1-4).
    - Tests: documented request body with valid JSON and the under-10,000 text rule; final-aggregate parse for th and en; MP3 hex aggregate decoded to WAV PCM 44.1 kHz mono; numeric milliseconds converted with microsecond precision; duration cross-check; missing final packet, missing `subtitles`, missing `audio`, non-zero `base_resp`, decreasing times, duplicate words; `language_boost` mapping; `auto` refusal; defaults; abort before send; no network in tests (injected `fetch`); fake provider id `fake`; a fake row is not a live cache hit.
    - Edge cases: empty audio; word offsets outside segment text; two segments with a repeated word; Thai and English words; `usage_voice_count` absent; text at 9,999 and 10,000 code points.

- [x] Task V1-2: `project.db` schema 5 migration, source origin, editor script and consent. `64c2bc5`. Evidence: 1,108 core/server/takes tests pass, 5 skipped; tsc/lint pass. Populated v4 migration, rollback, older versions, preview isolation, voice consent and snapshot parity pass. Existing empty script saves and text-only settings preservation pass. D6 clarifies that empty-script refusal applies to preview, not editor clearing.
    - Files: `packages/core/src/project-db.ts`, `packages/core/src/project-db.test.ts`, `packages/core/src/project-db.migration.test.ts`, `packages/core/src/project-db.crash.test.ts`, `packages/core/src/project.ts`, `packages/core/src/index.ts`, `packages/takes/src/snapshot.ts`, `packages/takes/src/snapshot.test.ts`, `apps/web/server/script-api.ts`, `apps/web/server/script-api.test.ts`.
    - Callers: `apps/web/server/project-sources.ts` (confirms the default origin), `apps/web/server/draft-job.ts`, `apps/web/server/take-api.ts`, `apps/web/server/storyboard-api.ts`, `apps/web/server/export-job.ts`, `apps/web/pages/api/export.ts`, `apps/web/pages/api/script.ts`. `SourceRow` test literals gain the two fields in `packages/core/src/project-db.test.ts`, `project-db.crash.test.ts`, `project.test.ts`, `library.test.ts`, `apps/web/server/test-project.ts`, `export-route.test.ts`, `storyboard-api.test.ts`, `take-api.test.ts`, `draft-job.test.ts`, `transcribe-service.test.ts`, `fs-api.test.ts`.
    - Tests: version 4→5; 3→5 and 2→5; version last; rollback on failure; `voice_id` and `voice_consent_at` NULL; `origin` defaults to `recording`; `media_hash` NULL for recordings; `setActiveSource` and `activateTakeSource` refuse a preview; `addSource({activate:true})` with preview refuses; `addSource` without the new fields still works; `scriptSnapshot` matches `take-api`'s `JSON.stringify(splitBeats(text).map(beat => ({beatId: beat.id, text: beat.text})))` exactly; editor revision equals the take revision for the same text; `editor_scripts.snapshot_json`; a missing row reads `script.md` once; `speech_quotes` header plus distinct parts and ordered beats; `speech_pricing.revision`; `speech_live_languages`; `speech_live_texts`; `speech_requests.status = 'reserved'`; `hear_records`; `speech_assets.provider`; preview hashes.
    - Edge cases: a version 4 project with takes and decisions; a crash between the ALTERs; a reopened migrated project; an empty script; a script.md with no row; a text whose split has a repeated beat.

- [x] Task V1-3: Speech store: request key, quote, confirmation, pricing, atomic publish. `b0ae659`. Evidence: 37 speech store tests, 51 targeted tests, 1,349 related tests pass, 7 skipped; typecheck and lint pass. Current context and passage limits checked; originally cached lost assets refuse; confirmed job binding, replay keys, saved pricing and actual fee checks pass. No provider calls. V1-4 must claim each send only once and recheck current gate and cost bounds before sending.
    - Files: `apps/web/server/speech-store.ts`, `apps/web/server/speech-store.test.ts`, `apps/web/server/speech-pricing.test.ts`, `apps/web/server/speech-pricing.ts`, `tools/speech-pricing.mjs`, `tools/speech-pricing.test.mjs`, `package.json` (the `speech:pricing` script), `packages/compose/src/prune.ts`, `packages/compose/src/prune.test.ts`.
    - Callers: `apps/web/server/speech-job.ts`, `apps/web/server/preview-job.ts`, `apps/web/pages/api/speech/quote.ts`, `confirm.ts`, `apps/web/server/prune-api.ts`.
    - Tests: canonical key for every changed field; purpose and `context_json`/`context_hash`; distinct `speech_quote_parts`; repeated beats share one part and one price; ordered `speech_quote_beats`; `ordered_keys_hash` without cache flags; `quote_hash` with them; a quote reserves each missing key once; a second quote shares the reserved key; cache hit before quote; per-part `priceCents`; the first-use fee in every distinct missing part; all-cached path creates no quote; 15-minute expiry; one-use confirmation idempotent by `confirmationId`; different confirmation gets `quote-used`; confirm rechecks live flag, pricing revision, voice consent, language approval, Thai text approval and context and answers `quote-stale`; a part ready after quote reduces the charge and never exceeds the quote; a cached part lost after quote gives `quote-stale`; concurrent same key; `charge_state` transitions; `none`, `charged` and `unknown` retries need a new quote; missing `usage_characters` gives `unknown` with no cost and stops the batch; byte check detects a missing and a corrupt file; write-temp-sync-rename; database commit after the file; an orphan is reported and kept; prune keeps every ready request asset and every revision asset; pricing missing; voice consent missing; language/text not approved; fake provider isolation; the pricing command writes an incremented revision and refuses a negative rate or fee; recorded cost above a distinct confirmed part or confirmed batch gives `unexpected-usage` and stops before the next send; a ready-after-quote part has confirmed cost zero; confirmed part and batch amounts persist.
    - Edge cases: zero-length text; text at 10,000 code points; a batch with 0 missing parts; a repeated beat; a project ID mismatch; a quote from another project; a changed pricing row between quote and confirm; a part that becomes ready or fails between quote and confirm.

- [x] Task V1-4: Speech job, routes and job kinds. `0d371be`. Evidence: 65 job/store tests, 1,208 related tests pass, 5 skipped; typecheck and lint pass. One-time `sent_at` claims, exact context and approvals, ordered per-part/batch guards, idempotent confirmation, key removal, recovery and asset route tested. Schema 5 adds `speech_requests.sent_at`; fresh and migrated schemas tested. Recovery runs on first project access and excludes active registry jobs. No live calls.
    - Files: `apps/web/server/speech-job.ts`, `apps/web/server/speech-job.test.ts`, `packages/core/src/jobs.ts`, `apps/web/server/jobs-api.ts`, `apps/web/server/jobs-api.test.ts`, `apps/web/pages/api/speech/quote.ts`, `apps/web/pages/api/speech/confirm.ts`, `apps/web/pages/api/media/speech/[assetId].ts`, `apps/web/server/media-file.ts` (asset branch).
    - Callers: `apps/web/lib/api-client.ts`, `apps/web/hooks/use-job.ts`.
    - Tests: route bodies and status codes from the Contracts table; job kind list; progress and cancel; abort after send records `unknown`; restart turns a stale `running` row into `failed`; missing key at quote; asset route serves only a stored speech asset and refuses traversal; confirm is the only route that starts a provider call; `hear` and `preview/build` refuse `speech-not-ready` and never synthesize; a cache hit needs no quote and starts no job; one confirmation starts one job for the exact batch.
    - Edge cases: confirm before quote; quote after cache hit; job restarted twice; media route with an unknown ID; a confirm after the pricing revision changed; a Hear with a missing part.

- [x] Task V1-5: Phase V1 check. Evidence: Sol accepted round 3; final gate above; schema 5 deltas (`sent_at`, `failure_revision`, `voice_fee_incurred`) recorded in spec Data and tested fresh and migrated. No live calls.
    - [x] Sol round 1 on `b0731b7`: REJECT. High F1–F4: asset provider scope, terminal unsent release, post-synthesis context check, fresh quote after every failure. Medium F5–F9: confirmed pricing revision, persisted voice fee, replay of confirmed parts, recovery lifecycle and empty legacy snapshot. No live calls. Fix after the current gate finishes.
    - [x] Gate attempt on `b0731b7` stopped before checks: heavy-run load hold (24.55 above 18, exit 1). No acceptance evidence from this run.
    - [x] Resolve F1–F9 `0624811`: provider scoped asset reads; finalization on every terminal path; stale context fails and retains charge/bytes for audit; failure revision binds fresh quote; confirmed pricing revision and voice fee persisted; confirmed result replay; first project-open recovery retries on failure; empty legacy snapshot persists. Evidence: 221 targeted tests and 1,220 related tests pass, 5 skipped; tsc and lint pass. No live calls.
    - [x] Gate on `4031bc0`: 2,869 tests pass, 7 skipped; typecheck, lint, build and both walkthroughs pass.
    - [x] Sol round 2 on `4031bc0`: REJECT. F1, F4–F9 resolved. F2 partial: cancel after awaited progress before send claim. F3 partial: publication must also check project voice identity. No new blockers.
    - [x] Fix F2/F3 `4b0b009`: recheck cancel immediately before send claim; shared context validator checks project, voice and consent before publication. Evidence: two Red failures; 223 targeted tests, 1,222 related tests pass, 5 skipped; typecheck and lint pass.
    - [x] Sol round 3 on `e85a2d4`: ACCEPT. F2 and F3 resolved; all nine V1 findings closed; no new blockers.
    - [x] Final gate on `e85a2d4`: `npm run check` 2,871 passed, 7 skipped; `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en).
    - Run the full `npm run check` through the heavy lock. All existing tests pass. No file outside `packages/ai` imports vendor speech code.
    - Measure: `Measure - User Manual Verification 'Phase V1'` (Protocol in `workflow.md`).

---

## Phase V2: Script anchors, cues and one media context [checkpoint: 6591434]
_Story ref: spec.md#story-v2-preview-the-planned-video-before-recording_

- [x] Task V2-1: Storyboard schema 2 with word and beat anchors `3a12b81`
    Evidence: hy4 flash free; schema 1 parses to an unbound word anchor, schema 2 round trip, optional token indexes, reversed bounds inside one beat refused, flags preserved; a read keeps the as-read version (`serializeStoryboardAsRead`), a save writes schema 2 (`upgradeStoryboard`); preview, export, resolve and look refuse beat anchors with `unresolved-anchor` until V2-3; Red 15 failed; 2,284 server/package tests, tsc and eslint pass. Note: image and video asset writes upgrade a schema 1 file on that explicit write.
    - Files: `packages/storyboard/src/types.ts`, `packages/storyboard/src/parse.ts`, `packages/storyboard/src/parse.test.ts`, `packages/storyboard/src/anchors.ts`, `packages/storyboard/src/anchors.test.ts`, `packages/storyboard/src/patches.ts`, `packages/storyboard/src/patches.test.ts`, `packages/storyboard/src/hash.ts`.
    - Callers: `apps/web/server/storyboard-api.ts`, `apps/web/server/image-api.ts`, `apps/web/server/resolve-api.ts`, `apps/web/server/look-api.ts`, `apps/web/components/StoryboardPreview.tsx`.
    - Tests: schema 1 parse to an unbound `WordAnchor`; schema 2 round trip; save writes schema 2; lock and disabled flags preserved; start beat after end beat refused; an absent token index stays absent; a present index must be a non-negative integer; a newer schema refused; content hash ignores `id` as today; a read-only GET keeps the canonical version after in-memory binding; an explicit save changes it.
    - Edge cases: a schema 1 document with a stale word id; a schema 2 scene with only one token; an empty beat; a token index beyond the beat.

- [x] Task V2-2: Pure `alignScriptTokens` and token spans `48972ce`
    Evidence: hy4 flash free; one alignment pass over the whole script reuses `alignTokens`, joins, number steps and the Thai repeat mark; steps carry `tokenIndex`, `takeWordIds`, times and `matched`; 15 English and 3 Thai tests (Red 15 failed); `alignTake` unchanged; 230 package tests, tsc, eslint pass. Risk for V2-3: pass transcript words with `id`; attempt ownership is the resolver's job.
    - Files: `packages/takes/src/align.ts`, `packages/takes/src/align.test.ts`, `packages/takes/src/align-thai.test.ts`, `packages/takes/src/index.ts`.
    - Callers: `apps/web/server/anchor-resolve.ts` (V2-3), `packages/takes/src/cards.ts` (V4-4).
    - Tests: one-to-one; 2–4 token join in each direction; number step; a name mismatch step; repeated token; Thai repeat mark; missing token; skipped beat; extra take word; token indexes count from zero; English unchanged fixtures.
    - Edge cases: a token that joins across a beat boundary is not joined; a number expression; overlapping take words; an empty beat.

- [x] Task V2-3: Anchor and cue resolver with visible unresolved reasons `16a8b90`
    Evidence: hy4 flash free; pure `resolveBeatAnchor`/`resolveWordAnchor` with every D7 reason, token defaults from the snapshot, in-memory word binding without a version change; beat cues through the token map, unresolved cues dropped and reported; recording context built from the take that owns the active source (`no-script-context` otherwise); preview and export refuse with 422 `unresolved-anchor` (scene ids and reasons), resolve, look and comments report per scene; Red 6 failed; 44 resolver/cue tests, 11 route tests; 2,352 server/package tests, tsc, eslint pass. Left for later phases: `replacedWordKeys` producer (V4), preview-source context (V2-4/V3), generated-word cues (V4).
    - Files: `apps/web/server/anchor-resolve.ts`, `apps/web/server/anchor-resolve.test.ts`, `apps/web/server/prop-cues.ts`, `apps/web/server/prop-cues.test.ts`.
    - Callers: `apps/web/server/storyboard-api.ts`, `apps/web/server/talk-ranges.ts`, `apps/web/server/storyboard-export.ts`, `apps/web/server/look-api.ts`, `apps/web/server/comments-api.ts`.
    - Tests: every row of the D7 table; absent token defaults from context; stale revision; locked scene; skipped beat; cut start word with kept end word; both removed; swap changes the attempt and leaves one; unmatched end token gives `end-token-missing`; two playing attempts give `ambiguous-attempt`; reversed intra-beat indexes refuse at save; a punch-in-replaced word gives `replaced-words`; preview word anchor gives `recording-words`; a schema 1 word anchor binds in memory when both ids exist; it stays `unbound-words` otherwise; a different transcript version gives `stale-words`; the read-only version does not change; cue by word; cue by beat token; a cue without or with a different `cueScriptRevision` gives `stale-cue`; a generated word gives no take-token cue; unresolved cue dropped and reported.
    - Edge cases: a scene whose start token maps to a removed word; a locked scene with a missing beat; a cue token after the last token.

- [x] Task V2-4: `MediaContext`, preview read and activation refusal
    - [x] Part 1 `2fff8e8` (hy4 flash free): `MediaContext` type and parser; absent context unchanged; `kind: recording` checks source, sequence, revision and transcript (foreign source gives 409 `stale-context`, another source's sequence gives 422 `unknown-revision`); `kind: preview` reads only the pointer (`previewPointer()`, test writer `setPreviewPointer()`), 404 `no-preview`, missing source or transcript refuse; beat anchors resolve against the pointer snapshot, word anchors give `recording-words`; comments give `preview-read-only`; preview export gives `preview-export-unavailable` until V3-3; storyboard version mismatch gives 409; Red 12 failed; 17 new tests; tsc and eslint pass.
    - [x] Part 2 `d7f32b2`: the 2.0 s PREVIEW card is the first output step, counted once in the plan, total frames and every resolver output time; brand steps keep position and duration; `includeBrand: false` drops title and outro but keeps the card; talk and disabled scenes plan `Camera: <beat text>`; inset and side-by-side plan `previewLayout: full-frame`; beat cues resolve against the pointer snapshot; recording export and resolver share one frame rounding; Red 8 failed; 2,705 package/server/lib/component tests, tsc, eslint pass. Components do not read `output` yet (V3-4).
    - Files: `apps/web/server/storyboard-api.ts`, `apps/web/server/storyboard-api.test.ts`, `apps/web/server/resolve-api.ts`, `apps/web/server/look-api.ts`, `apps/web/server/comments-api.ts`, `apps/web/server/talk-ranges.ts`, `apps/web/server/talk-ranges.test.ts`, `apps/web/pages/api/storyboard/preview.ts`, `apps/web/pages/api/resolve.ts`, `apps/web/pages/api/look.ts`, `apps/web/pages/api/comments.ts`.
    - Callers: `apps/web/components/EditWorkspace.tsx`, `apps/web/components/StoryboardPreview.tsx`, `apps/web/components/DeliverWorkspace.tsx`, `apps/web/lib/api-client.ts`.
    - Tests: absent `context` reads the active recording as today; an old client that omits it still gets a preview; explicit `kind: "recording"` checks the source and sequence; explicit `kind: "preview"` reads the pointer and never the active source; 404 `no-preview`; preview context on comments gives `preview-read-only`; export with `context` uses its sequence and revision; storyboard version mismatch gives 409; the preview uses `computeSceneSlices` with fps and `frameRoundTimeline`, not a microsecond split; the preview plan starts with the 2.0 s card and includes brand steps; the preview, resolver and export agree on the same output frame including the card and brand frames once; preview layout full-frame; disabled scene as talk; a schema 1 word anchor resolves in memory with no version change.
    - Edge cases: a pointer whose source or transcript row is missing; a context revision from another sequence; a storyboard saved during the read; a context with a foreign source; a scene at frame 0.

- [x] Task V2-5: Phase V2 check. Evidence: Sol ACCEPT round 4 plus short check; gate above. Sol rounds 1-3 rejected (13 + 8 findings closed). Known limits: `replacedWordKeys` producer is V4; PREVIEW card render is V3-3.
    - [x] Sol round 1 on `dd53867`: REJECT. High: V2-A01 save never binds word anchors; A02 reversed cross-beat order accepted at save; A03 word anchors skip scope checks without a take; A04 context built from current state, not the requested snapshot; A05 recording context misses script revision and uses 422 for foreign source; A06 preview/export accept a context without `storyboardVersion`; A07 unresolved cues stay in render props; A08 ambiguous attempt still resolves cues; A09 only export supplies source video duration and fps; A10 frame-agreement test never reads an export timeline. Medium: A11 resolve and look ignore the version; A12 word anchors skip `replacedWordKeys`; A13 skill `storyboard-example.mjs` merges legacy anchors. Accepted: version-preserving reads, schema 2 serialization, token alignment, pointer isolation, PREVIEW card placement.
    - [x] Fix V2-A01..A13 `04c6b1e` (hy4 flash free): save binds word anchors and refuses reversed cross-beat order; word anchors resolve without a take; context built from the requested revision and transcript; every recording context field checked (409 `stale-context`, 422 `unknown-revision` only for an unknown revision of the right sequence); explicit context needs `storyboardVersion`; unresolved cue items removed from render props; ambiguous beat drops cues; one shared source-timing helper for all readers; frame test compares the compiled timeline; skill `storyboard-example.mjs` emits schema 2 anchors (8 node tests). 2,717 tests, tsc, eslint pass. Note: A09 changes the last-frame rule when audio outruns video.
    - [x] Sol round 2 on `a1366af`: REJECT. Resolved A01, A03, A06, A09, A11, A12, A13. Partial: A02 (preview pointer snapshot missing from order check), A04 (legacy preview/export build contexts apart), A05 (preview identity check order), A07 (templates still draw stamp/pin on default schedule), A08 (look omits `beatIssues`), A10 (frame test too weak). New: B01 stale cue must win over ambiguous attempt; B02 dropped cues still render (crime-a, crime-b). The gate on `a1366af` was stopped on purpose and is void.
    - [x] Fix round 2 `e31ce1b`: preview pointer snapshot in the beat-order check; legacy preview/export anchor from the state already read; preview identity checked before revision (404/409/422/404); unresolved cues emit a `*CueSuppressed` marker and crime-a/crime-b draw no stamp or pin; look passes `beatIssues`; frame test uses 3 scenes, fractional boundaries, 24 fps, mutation proof (floor fails); stale cue wins over ambiguous. 2,872 tests, tsc, eslint pass.
    - [x] Sol round 3 on `f91b8ec`: REJECT. A02, A04, A05, A08, A10, B01 resolved; A07/B02 partial (count-up default schedule); C01 `.d.mts` gaps.
    - [x] Fix round 3 `1b33049`: `StatCounter` shows the final value statically when `countCueSuppressed`; every cue reader audited (stamp, count, pin suppressed; content-timing cues drop unresolved items); both `.d.mts` complete with an export-list test; 2,880 tests, tsc, eslint pass.
    - [x] Sol round 4 on `f10b483`: ACCEPT (A07, B02, C01 resolved).
    - [x] Gate on `f10b483`: `npm run check` 3,024 passed; `npm run e2e` FAIL: preview 422 `words-removed` for the walkthrough's unbound schema 1 anchors (the word-only context applied the kept-state rule to unbound anchors).
    - [x] Fix `df085fb`: `resolveWordAnchor` applies `words-removed` only to bound (schema 2) anchors; unbound anchors keep legacy placement when both ids exist; server regression test for the walkthrough sequence (Red 422→200); walkthrough prints the 422 body. e2e PASS, e2e:draft PASS (th, en), 2,881 tests.
    - [x] Sol short check on `ee2907a`: ACCEPT (no D7 conflict; A01 and A03 stay resolved). Clean gate on `ee2907a`: `npm run check` 3,025 passed, 7 skipped; `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en).
    - Full `npm run check`; old storyboard schema 1 tests and exports pass.
    - Measure - User Manual Verification 'Phase V2'.

---

## Phase V3: Preview source, animatic and export [checkpoint: cdd75ef]
_Story ref: spec.md#story-v2-preview-the-planned-video-before-recording_

- [x] Task V3-1: Batch preview quote, per-beat cache and partial failure `5411c5c`
    Evidence: hy4 flash free; `preview-plan.ts` plans beats, distinct parts and ordered rows from the current editor script; `POST /api/preview/quote` (cached parts excluded, `all-cached` state, own first-use fee per missing part, `liveEnabled`/`liveNotice`); `POST /api/preview/build` validates and answers 503 `preview-build-unavailable` until V3-2 installs the runner; 1-sentence and 25-word limits; Red: two suites failed to load; 29 new tests; 2,910 tests, tsc, eslint pass. Choices: foreign quote gives 409 `quote-stale`; fake provider revision 0.
    - Files: `apps/web/server/preview-plan.ts`, `apps/web/server/preview-plan.test.ts`, `apps/web/server/speech-store.ts`, `apps/web/pages/api/preview/build.ts`.
    - Callers: `apps/web/components/StoryboardPreview.tsx`, `apps/web/lib/api-client.ts`.
    - Tests: one request key per distinct text/settings; repeated beats share one part and one price; ordered `speech_quote_beats`; per-beat settings in the key; each distinct missing part includes its own first-use fee; cached beats are excluded from the price; all-cached path needs no quote; one failed beat keeps the others ready; resume quotes only missing distinct parts; a changed script revision or pricing revision gives `quote-stale`; the batch is reconstructible from `speech_quote_parts` and `speech_quote_beats`; a new planned preview always reads the current `editor_scripts` snapshot, even with an earlier take; recorded resolution uses the take snapshot.
    - Edge cases: 40 beats; a repeated beat; one beat over 25 words; a beat with no text; all beats cached; a script save between quote and build.

- [x] Task V3-2: Preview job: per-beat generate, join, loudness, transcript, pointer `fe8a3f8`
    Evidence: hy4 flash free; `preview-job.ts` joins ready beats with 0.7 s gaps at exact sample offsets, shifts word timings, gain-only -16 LUFS with a 1 ms duration gate, builds the identity hash, publishes source, one-clip sequence, transcript and pointer in one `BEGIN IMMEDIATE` transaction (`publishPreview`), never active, stale job discards only; `POST /api/preview/build` starts the registry job (202 `jobId`); never synthesizes; Red: missing modules; 30 new tests incl. 3 real-ffmpeg integration (measured near -16 LUFS); 2,940 tests, tsc, eslint pass. Choices: asset `assets/preview/<sha256>.wav`, word ids `preview:w<n>`. Risk: a non-abort error can leave temp files under `assets/preview`.
    - Files: `apps/web/server/preview-job.ts`, `apps/web/server/preview-job.test.ts`, `apps/web/server/preview-job.integration.test.ts`, `apps/web/server/project-sources.ts`.
    - Callers: `apps/web/pages/api/preview/build.ts`, `apps/web/server/speech-job.ts`.
    - Tests: 0.7 s joins at exact sample offsets; word offsets; -16 LUFS gain-only normalization; duration check; transcript engine and language; preview identity includes script revision, settings hash, ordered keys, beat keys, bytes hash and timing hash; a rebuild with different bytes or timings gets a new source; preview source not active; pointer replacement is atomic; a stale job discards publication only and deletes no file; `preview/build` refuses `speech-not-ready` and never synthesizes; missing beat never publishes a partial source; restart behavior.
    - Edge cases: one-beat script; a repeated beat; a beat with a leading pause; a 30-beat script; normalization that changes duration above 1 ms; the same bytes from two different scripts; a rebuild with different bytes.

- [x] Task V3-3: Preview plan and export with the PREVIEW card `4a1424a` (WIP `d10f2da`)
    - Evidence: the 2.0 s PREVIEW card is the first export step; brand steps keep their place; the audio-only slice uses the synthetic source; the export name is `preview-<8 hex>`; provenance carries the label "PREVIEW — synthetic voice" and the pointer context; talk and disabled scenes show `Camera: <beat text>`; inset scenes are full-frame. Real ffmpeg check: frames equal the plan, 48 kHz stereo, -16 LUFS within 1 LU, the resolver scene start equals the export frame. 2,958 tests pass (7 skipped); tsc and eslint pass.
    - Fixed: `preview-job.test.ts` used a past fixed clock against the real DB clock and failed after 2026-11-30; the test clock is now 2030-01-01.
    - Files: `apps/web/server/storyboard-api.ts`, `apps/web/server/storyboard-export.ts`, `apps/web/server/storyboard-export.test.ts`, `packages/compose/src/assemble.ts`, `packages/compose/src/assemble.test.ts`, `packages/compose/src/render-step.ts`, `packages/compose/src/provenance.ts`.
    - Callers: `apps/web/pages/api/storyboard/preview.ts`, `apps/web/pages/api/storyboard/export.ts`, `apps/web/components/ExportControls.tsx`.
    - Tests: 2.0 s PREVIEW card first in the player and export; title and outro unchanged; frame count equals the complete preview plan, including the card once; output time includes the card and brand frames; the resolver's preview time equals the export frame; 48 kHz stereo; -16 LUFS within 1 LU; label in provenance; preview context in provenance; talk placeholder; full-frame inset; disabled slide as talk; unresolved anchor refuses.
    - Edge cases: `includeBrand: false`; no title; zero renderable scenes; a card longer than the title; a scene at frame 0.

- [x] Task V3-4: Preview panel and label in the UI `77d64d6`
    - Green dispatched 2026-12-02 to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota pick; hy4 flash free and hungerg free answered "Model not available").
    - Round 1 (uncommitted): panel, hook, label, card and placeholder in `StoryboardPreview`, quote echo of `scriptRevision` and `beats`; 512 component/hook/lib tests pass. Gap found in review: nothing loads or exports the synthetic preview. Round 2 sent: `GET /api/preview/pointer`, preview choice in Deliver, preview export with the label.
    - Round 2 merged in the same commit: pointer route (head revision read, 404 `no-preview`, 409 `preview-sequence-missing`), Recording / Preview choice in Deliver with the full preview context, preview export with the label, root-scoped ready signal `apps/web/lib/preview-ready.ts` (page-size ratchet kept `pages/index.tsx` at 847 lines). Evidence: `npm run check` exit 0, 3,152 tests pass (7 skipped), build passes.
    - Files: `apps/web/components/StoryboardPreview.tsx`, `apps/web/components/StoryboardPreview.test.tsx`, `apps/web/components/PreviewVoicePanel.tsx`, `apps/web/components/PreviewVoicePanel.test.tsx`, `apps/web/components/EditWorkspace.tsx`, `apps/web/hooks/use-preview.ts`, `apps/web/hooks/use-preview.test.tsx`, `apps/web/lib/api-client.ts`.
    - Callers: `apps/web/pages/index.tsx`, `apps/web/components/TopBar.tsx`.
    - Tests: language choice shown for `auto`; no detection; quote shown before confirmation; cache note; "Preview (synthetic voice)" label; unresolved scene message; keyboard and focus; no paid call without confirmation; Thai and English labels.
    - Edge cases: a project with no take; a stale preview; a project with no voice set.

- [x] Task V3-4b: Project voice setting with the consent sentence (found at V3-5: spec line 125 requires it, no route or UI existed; the walkthrough wrote `project.voice_id` in SQLite)
    - Files: `apps/web/server/` voice handler, `apps/web/pages/api/projects/voice.ts` or the projects route, `apps/web/lib/api-client.ts`, a voice control component next to `SpokenLanguageControl`, `tools/e2e/walkthrough.mjs`.
    - Tests: save needs the exact sentence "Use only your own voice. This app does not clone voices." accepted; save records `voice_consent_at`; clearing the voice; empty or overlong voice id refused; no clone, upload or voice library; the panel's "no voice set" message points to the setting; the walkthrough sets the voice through the UI.
    - Evidence: `01dff95`. Route, control and walkthrough; consent sentence in one browser-safe constant `packages/core/src/voice-consent.ts`; a body without `voiceId` is refused (does not clear).

- [x] Task V3-5: Phase V3 check and browser walkthrough `d54680d`
    - Walkthrough preview path (fake provider, `SPEECH_PROVIDER=fake`, no MiniMax key) dispatched 2026-12-02 to `opencode-go/muse-spark-1.3-contributor#high`. Walkthrough preview path PASS with the loudnorm fix `2ef1598` (digital silence gave NaN, AAC refused the step; Red proven). Then: `npm run check`, `npm run e2e`, `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` on a clean tree, then Sol V3 review round 1.
    - Gate on `01dff95` (2026-12-02): `npm run check` exit 0, 3,172 tests pass (7 skipped); `npm run e2e` PASS with the voice path; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Logs: `~/.cache/verbal-v3-check.log`, `~/.cache/verbal-v3-e2e.log`, `~/.cache/verbal-v3-draft.log`.
    - [x] Sol phase-acceptance agent on `a013a6b`: blocked (V3-A01: it wants separate Review A/B/C, adversarial and UX results, which the one-reviewer rule of 2026-11-29 does not run). No code findings. Evidence: agent result 2026-12-02.
    - [x] Sol V3 review round 1 on `3ae8ab9` (single reviewer): REJECT. Audit `~/.cache/verbal-v3-review-r1.md`. High: A01 preview needs a recording transcript in Deliver; A02 no animatic player; A03 preview and export use different brand settings; A04 quote omits characters, model, voice, pricing revision, expiry and the confirmed/recorded amounts. Medium: A05 preview state not bound to the root, notifier unmounts outside Edit; A06 cached publication needs pricing and takes the model from the latest quote; A07 unparsed loudness gives zero gain, final loudness unverified, clipping. Low: A08 temp WAVs after failures; A09 clock-based stale check. Sound: atomic publish, never-active source, gaps, card, export name and provenance, confirm on click, language rule, root checks, consent, NaN guard.
    - [x] Fix V3-A01..A09. A06-A09 `cadc409` (Red 16 of 40; 40 unit and 6 ffmpeg integration tests pass). A01-A05 `74c948a`: preview without a recording, animatic player through the export pipeline (`cache/animatic/<hash>.mp4`, cache key with the sequence revision), one brand for plan, animatic and export, full quote with Estimated/Confirmed/Recorded, root-bound flow. The preview job result adds `model`, `loudnessLufs`, `loudnessCapped`.
    - Evidence: gate on `74c948a` (2026-12-02): `npm run check` exit 0, 3,226 tests pass (7 skipped); `npm run e2e` PASS (voice project with no media: estimate labeled, one confirm, recorded amount, animatic plays 6.7 s, preview export 48 kHz stereo with the label); `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en).
    - [x] Sol V3 review round 2 on `a186b95`: REJECT. Audit `~/.cache/verbal-v3-review-r2.md`. Closed: A01, A02, A06, A08, A09. Open: A03 brand snapshot and player invalidation; A04 confirmed amount during generation, cost kept on failure, unknown vs zero; A05 project switch clears pointer and busy state; A07 -70 LUFS floor is not proof of silence, report a capped result. New: B01 High canonical path containment for the animatic cache; B02 Medium cache key misses music content, cached file not validated; B03 High `keepOutputName` reachable from the public export body; B04 Medium player mounts before the job is done.
    - [x] Fix round 2 findings (server A07, B01-B03; UI A03-A05, B04 in two workers). Server `256c96b`, UI `5304d46`.
      - UI worker failed with a model server error before any change (2026-12-02); restarted in a fresh session on `opencode-go/muse-spark-1.3-contributor#high`.
      - Server part `256c96b`: A07 (silence needs a silent true peak; `short` kind peak-normalized and capped), B01 (lstat/realpath containment), B02 (key binds music content, preset, renderer; sidecar pins the planned duration), B03 (`keepOutputName` internal). Red 13 + 3. Evidence: server suite 966 pass (5 skipped), tsc and eslint clean.
      - UI part round 1 (uncommitted): A03 snapshot and stale mark, A04 Confirmed through all stages and Recorded unknown vs zero, A05 full reset and request generations, B04 player only on done, A07 capped loudness line; apps/web 1,541 tests pass; e2e PASS. Follow-up sent: stale plan disables preview Export and Play animatic; the same snapshot rule for the recording plan.
      - UI part committed `5304d46`: stale plan disables preview Export and Play animatic with a message; recording plan uses the same snapshot; fresh recording export body unchanged.
    - Evidence: gate on `5304d46` (2026-12-02): `npm run check` exit 0, 3,273 tests pass (7 skipped); `npm run e2e` PASS (voice path, animatic 6.7 s, preview export 48 kHz stereo with the label); `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en).
    - [x] Sol V3 review round 3 on `68f9f20`: REJECT. Audit `~/.cache/verbal-v3-review-r3.md`. Closed: B02, B03, B04. Open: A03 old animatic id survives a reload; A04 poll rejection and cancelled speech jobs lose costs or reach the build; A05 one shared generation counter; A07 final check needs a valid peak; B01 sidecar read and mkdir before containment. New: C01 off-plan animatic reaches `done`.
    - Decision (orchestrator, 2026-12-02): Sol flags the two-round remediation limit. AGENTS.md says never wait for the PM and names a third review round as the orchestrator's call, so round 3 fixes and a round 4 review go ahead. Reported to the PM in the turn report.
    - [x] Fix round 3 findings (server A07, B01, C01; UI A03, A04, A05 in two workers). `f92dd13`. Red: server 4, UI 8.
    - Evidence: gate on `f92dd13` (2026-12-02): `npm run check` exit 0, 3,284 tests pass (7 skipped); `npm run e2e` PASS (voice path, animatic 6.7 s, preview export 48 kHz stereo with the label, no console errors); `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en).
    - [x] Sol V3 review round 4 on `7269e20`: REJECT. Audit `~/.cache/verbal-v3-review-r4.md`. Closed: A03, A04, A07, B01, C01. Open: A05 the pointer subscription keeps its first generation, so a build finishing after Deliver reopens is dropped. New: D01 concurrent identical animatic jobs share one file; a failed verification can remove another job's valid output.
    - [x] Fix round 4 findings (orchestrator, Opus) `dcc81d4`. A05: per-read pointer generation; a done build always rereads the pointer for the open project. D01: identical requests join the running job; private render file, renamed over the cache file only after the plan check. Red: 3 tests failed before the fix (A05 1, D01 2).
    - Evidence: gate on `dcc81d4` (2026-12-02): `npm run check` exit 0, 3,287 tests pass (7 skipped); `npm run e2e` PASS (animatic 6.7 s, preview export 48 kHz stereo with the label, no console errors); `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en).
    - [x] Sol V3 review round 5 on `d54680d`: ACCEPT. A05 and D01 closed. Nonblocking Low: E01 simultaneous first requests can start duplicate renders before the job is registered; E02 the done animatic job and its provenance keep the private file path. Both go to Task V3-6 (fix by default), not to tech debt.
    - Full `npm run check`; `npm run e2e` preview path with the fake provider; UX gate.
    - Measure - User Manual Verification 'Phase V3'.

---

- [x] Task V3-6: Sol round 5 Low findings E01 and E02 (after the V3 checkpoint) `bc86f79`
    - E01: reserve the animatic cache key before any await, so simultaneous first requests share one job.
    - E02: the done animatic job result and the provenance name the published `<id>.mp4`, not the private render file.
    - Also fixed: a one-commit flash of "No Transcript Yet" next to the preview choice (the flaky `deliver-preview-source` test); the choice now switches in the same update as the pointer. Red: 3 tests failed before the fix (E01, E02, flash 3 of 3 runs).
    - Evidence: `npm run check` exit 0 on `bc86f79`, 3,289 tests pass (7 skipped); `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Two earlier runs failed only on wall-clock tests under load (`sequence-api.perf.test.ts` 306 ms vs 150 ms, `project-db.test.ts` undo/redo ratio); both pass alone; recorded in `measure/tech-debt.md`. Sol reviews V3-6 with Phase V4.

## Phase V4: Punch-in, generated item, cover and sound match
_Story ref: spec.md#story-v3-punch-in-a-word-or-phrase_

- [x] Task V4-1: `Generated` item, `punchIn` operation and validation `c366da0`
    - Green dispatched 2026-12-02 with V4-2 in one change set to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota pick).
    - Merge rule: V4-1 does not merge alone. Its consumers in V4-2 land in the same change set, so no build adds an item kind with an unhandled consumer.
    - Files: `packages/sequence/src/types.ts`, `packages/sequence/src/apply.ts`, `packages/sequence/src/validate.ts`, `packages/sequence/src/compile.ts`, `packages/sequence/src/project.ts`, `packages/sequence/src/history.ts`, `packages/sequence/src/index.ts`, `packages/sequence/src/apply.test.ts`, `packages/sequence/src/validate.test.ts`, `packages/sequence/src/apply.property.test.ts`, `packages/sequence/src/compile.property.test.ts`.
    - Callers: `packages/core/src/project-db.ts` (`applyOperation`, `view`, `stateAt`), `apps/web/server/sequence-api.ts`.
    - Tests: one input state validation; sorted targets; one passage with removed ranges between targets; two disjoint targets inside one clip with a kept fragment refuse; a kept clip, gap or generated item between targets refuses; 30 s limit; at least one word; deterministic item IDs; removed markers carry `punchInId`; generated item before the first marker; `coverSourceSeconds`; shared `restoreEligibility` for restore and swap; coverage invariant; compile with identity, cover and offset; projection with word midpoints and `<punchInId>:w<n>@<itemId>` keys; words validated against the full asset; a paragraph break inside a punch-in-replaced marker refuses; undo/redo exact state; fold replays a stored operation without the store; idempotent `opId`; stale revision.
    - Edge cases: target at clip start; target at clip end; adjacent targets; a target that covers the whole clip; a second punch-in next to the first; a word exactly on a split boundary; a paragraph break at a generated edge.

- [x] Task V4-2: Every consumer of the generated item `c366da0`
    - Evidence: one change set with V4-1. `npm run check` exit 0, 3,342 tests pass (7 skipped); `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Orchestrator review fix: the sequence route dropped no client-sent asset facts, so a forged punch-in could name any asset; the route now strips them and refuses until Hear fills them (Red: 500 before, 422 after).
    - Carried to V4-3/V4-5: the route fills the asset facts from the Hear record (V4-3); the storyboard export plays generated runs as silence until the matched audio step and the D12 cover land (V4-5).
    - Files: `packages/sequence/src/select.ts`, `packages/sequence/src/adapter.ts`, `packages/sequence/src/roundtrip.test.ts`, `packages/sequence/src/select.test.ts`, `packages/sequence/src/adapter.test.ts`, `packages/core/src/project-db.ts`, `packages/core/src/search.ts`, `packages/core/src/transcript.ts`, `packages/cleanup/src/freeze.ts`, `packages/media/src/export.ts`, `apps/web/server/export-job.ts`, `apps/web/server/talk-ranges.ts`, `apps/web/pages/api/export.ts`, `apps/web/hooks/use-playback-sync.ts`, `apps/web/components/PlaybackScreen.tsx`, `apps/web/lib/api-client.ts`, `apps/web/server/sequence-api.ts`.
    - Callers: the plain export, the storyboard export, playback, search, freeze, transcript view and Undo labels.
    - Tests: cut splits and offsets; cut entirely leaves markers; restore and swap.restore share eligibility; both refuse a replaced marker while its generated item remains; both are allowed after the last part is cut; move whole only and moves `coverSourceSeconds`; swap refuses a generated target but checks its restore list; point inside generated refuses; a paragraph break inside a replaced marker refuses; compiled item carries `itemId`, resolved cover and `visualOffsetSeconds`; a split keeps the cover and adds the offset; a cut piece uses `inSeconds`; selection rules; search finds a generated word; retranscription leaves generated words; freeze round trip; plain export with one generated item and the same cover; playback schedule with the same cover; missing asset stops with one sentence; old operations unchanged.
    - Edge cases: two generated items adjacent; generated item at the sequence start; generated area at the end; a cut that empties a generated item then Restore; a scene boundary inside generated material.

- [x] Task V4-3: Hear job, sound match and matched asset store `4ed016d`
    - Green dispatched 2026-12-02 to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota pick); includes filling the punch-in asset facts from the Hear record in the sequence route.
    - Evidence: `npm run check` exit 0 on `4ed016d` (2026-12-02), 3,381 tests pass (7 skipped), including 7 real-ffmpeg Hear integration tests; `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Worker Red 8.
    - Orchestrator review fix: the route compared `op.assetId` with the provider asset, so a client that sent the matched asset from the Hear result (spec D9 line "the matched asset from Hear", D13 "That hash is the generated item's assetId") always got `heard-mismatch`. The route now compares with the matched asset; new test refuses the provider id; the route and integration tests send the matched id.
    - Readings kept: `heardId` is the Hear job id; a revision change answers `heard-expired` (D13: the record expires when the revision changes); a stored target list must equal the client list in canonical JSON.
    - Files: `apps/web/server/hear-job.ts`, `apps/web/server/hear-job.test.ts`, `apps/web/server/hear-job.integration.test.ts`, `apps/web/server/speech-store.ts`, `apps/web/pages/api/speech/hear.ts`.
    - Callers: `apps/web/components/PunchInPanel.tsx`, `apps/web/server/sequence-api.ts`.
    - Tests: `G_speech_dB = clamp(L_surround - L_clip, -12, +12)`; gain clamp and true-peak guard; non-finite or -infinity measurement uses the finite side or 0 dB; room-tone search backward and forward; room-tone level at the source window and `G_room_dB`; no-pause fallback; no room tone from a target; 20 ms fades inside the clip; short and very short clip; 48 kHz stereo; unchanged duration; edge criteria: no overlap, first/last sample 0, monotonic fade, samples within [-1, 1]; Hear refuses `stale-transcript` before target resolution or job creation; Hear refuses `speech-not-ready` and never synthesizes; Hear writes one `hear_records` row and the matched asset only; the row binds project, source, sequence, transcript version, revision, targets, card, text hash, settings hash, asset, provider asset, duration, words and cover source; Insert carries `op.transcriptVersion` and `op.heardSettingsHash` and checks every field; changed settings hash or a retranscription with unchanged sequence revision refuses; 10 s refusal keeps the cache; record expiry and revision mismatch.
    - Edge cases: adjacent clips; silent source; one target at the source start; a clip at 60 ms; a clip at 30 ms; a source with no room tone; a missing ready part; a retranscription after Hear.

- [x] Task V4-4: Fix with my voice, target derivation and Insert binding `a64b92d`
    - Green dispatched 2026-12-02 to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota pick), same worker session as V4-1 to V4-3.
    - Files: `packages/takes/src/cards.ts`, `packages/takes/src/cards.test.ts`, `apps/web/server/review-cards.ts`, `apps/web/server/review-cards.test.ts`, `apps/web/server/card-fix.ts`, `apps/web/server/card-fix.test.ts`, `apps/web/server/sequence-api.ts`, `apps/web/components/PunchInPanel.tsx`, `apps/web/components/PunchInPanel.test.tsx`, `apps/web/components/ReviewCards.tsx`, `apps/web/components/ReviewCards.test.tsx`.
    - Callers: `apps/web/pages/api/takes/cards.ts`, `apps/web/hooks/use-review-cards.ts`, `apps/web/components/EditWorkspace.tsx`.
    - Tests: number or name keeps priority when `no-good-attempt` also applies; exactly one unique short span offers the action; a number span; a unique name substitution span; a missing or ambiguous name disables; a gap number disables; two or more separate error spans disable; a span over 25 words or 10 s disables; two playing attempts disable; skipped and no-good alone do not offer; card identity and revision binding; transcript version mismatch; span list change; heard clip mismatch; Keep deletion in the same transaction; an effective Swap closes the card and no action exists until Undo; the action does not reappear after Insert; Undo reopens and Redo closes.
    - Edge cases: two equal number expressions; a number that spans several words; a manually restored attempt that leaves two playing; a Swap to another attempt; a card after one punch-in; a card with one number and one name error.
    - Evidence: `npm run check` exit 0 on `a64b92d` (2026-12-03), 3,416 tests pass (7 skipped); `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Worker Red 23.
    - Orchestrator review fix: `checkCardFix` ran under the project lock but before `BEGIN IMMEDIATE`. Spec D14 says "Inside one transaction the server re-derives the single span". It now runs in the `applyOperation` card check; `CardOperationCheck` may return a 409 `card-changed` refusal.
    - Readings kept: Hear binding runs before card binding, so a retranscription answers `heard-mismatch` at the route (`checkCardFix` alone answers `card-changed`, unit-tested); a repeated name collapses to one ambiguity refusal; an over-limit span gets its own sentence because the spec names none; Thai skips name derivation, as the classifier does.

- [x] Task V4-5: Automatic cover and export rendering `1a6ee65`
    - Green dispatched 2026-12-03 to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota pick), same worker session as V4-1 to V4-4.
    - Worker PASS 2026-12-03 (Red 35, 3,270 tests). Orchestrator review sent back 7 items: removed-word anchor position with a generated item, plain-export output aliasing against the matched audio, a thin export route, the probed duration for the keep-picture clamp, one renderer-missing message, a warning for a missing scene picture, and a real-ffmpeg concat proof.
    - Files: `apps/web/server/cover.ts`, `apps/web/server/cover.test.ts`, `packages/compose/src/assemble.ts`, `packages/compose/src/render-step.ts`, `packages/compose/src/slice-media.ts`, `packages/compose/src/types.ts`, `apps/web/server/storyboard-export.ts`, `apps/web/server/storyboard-export.test.ts`.
    - Callers: `apps/web/pages/api/storyboard/export.ts`, `apps/web/server/talk-ranges.ts`.
    - Tests: the four precedence rules; keep-picture is one muted source-video policy with last-frame freeze and `coverSourceSeconds + visualOffsetSeconds`; no audio-bearing still; slide props with a clamped cue; generated image and video; video loop; disabled slide falls to text card; missing asset falls to text card with a warning; scene boundary does not change the cover and the split piece keeps the offset; cut pieces use coherent offsets; plain export and playback call the same cover; muted source audio.
    - Edge cases: keep-picture with no scene; a scene at the generated item's start that was deleted; a generated item at the sequence start; a 0.3 s clip; a cover source offset past the source end.
    - Evidence: `npm run check` exit 0 on `1a6ee65` (2026-12-03), 3,471 tests pass (7 skipped); `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Worker Red 35 + 5 in the fix round.
    - Review round 1 fixes: removed range replaced by a punch-in anchors at its generated item (`itemOffsets`); plain export refuses an output path that aliases a matched clip; plain-export job moved to `apps/web/server/plain-generated-export.ts`; keep-picture clamps to the probed video length in both exports; one `RENDERER_MISSING_MESSAGE`; a missing scene picture plays as talk with a provenance warning; real-ffmpeg concat proof.
    - Readings kept: a cue after the cover start shows from frame 0; plain export passes no loudness (legacy levels); deviations from the Files list (`storyboard-api.ts`, `pages/api/export.ts`) follow the spec rows for storyboard and plain export.
    - Open: playback has no client cover view yet (the schedule builder threads covers); a text-card cover in the plain export needs the Remotion renderer (503 otherwise).

- [x] Task V4-7: Playback of generated items (spec D10 Playback row, D12) `3b51be3`
    - Gap found 2026-12-03 in the V4-5 review: the Edit player plays the raw source file and has no compiled timeline. `buildPlaybackSchedule` has no caller, and nothing sets `missingGeneratedItemId`. The creator cannot hear a punch-in in context before export.
    - Orchestrator default (Daniel or the PM can reverse): playback is a rendered file. "Play edit" in the Edit pane renders the edited revision through the plain-export path (`plain-generated-export.ts`, the same `chooseCover` and generated-step renderer, D12 "There is no second cover policy") into a private cache file, as a job, and plays it in the existing player. A missing asset refuses with the D10 sentence. A revision change marks the file stale. The unused client schedule is removed.
    - Green dispatched 2026-12-03 to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota pick), same worker session.
    - Worker PASS 2026-12-03 (Red 27, 3,321 tests). The orchestrator review sent back 6 items: a missing or escaping matched file must give the 409 sentence, a `playback` job kind, the shared `pollJob` in place of a private poll loop, no source-time highlight, seek or waveform while the edit plays, a creator error sentence, and a limit on old play-edit files (newest 3 per sequence).
    - Evidence: `npm run check` exit 0 on `3b51be3` (2026-12-03), 3,519 tests pass (7 skipped); `npm run e2e` PASS; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Worker Red 27 + 10 in the fix round; orchestrator Red 1 (attempt play while the edit plays).
    - Readings kept: the rendered file replaces the spec's client schedule (orchestrator default, form open for Daniel); the skip-link path has 7 stops, because Play edit sits on it (PM-reversible); a retranscription gives a new key; audio-only sources refuse 400.
    - Open: no e2e fixture with a generated item yet (V4-6 adds it); concurrent identical starts join only inside one server process.
- [x] Task V4-8: Punch in from a transcript selection (Story V3, first criterion) `2dff509`
    - Gap found 2026-12-03 by the V4-6 worker: `PunchInPanel` opens only from a review card ("Fix with my voice"). The Edit view has no "Punch in" action for selected recorded words. The server already accepts a `punchIn` without `card`.
    - Build: a "Punch in" action on a selection of recorded words opens the panel without a card (selected text, correct-text field, quote, Hear, Insert). The language comes from the transcript, or the panel asks Thai or English first. A selection over generated words refuses with the D9 sentence.
    - Green dispatched 2026-12-03 to `opencode-go/muse-spark-1.3-contributor#high` (ra-quota second pick; same session that built `PunchInPanel`).
    - Evidence: worker gate on the working tree 2026-12-03: tsc clean, eslint clean, 3,349 tests pass (7 skipped), `npm run e2e` PASS, `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en). Worker Red 9 + 6 in the fix round; orchestrator Red 1 (the panel is a named region). The full `npm run check` runs again in the V4-6 gate.
    - Orchestrator review fixes: the selection Insert waits for the edit queue; the text and the targets come from one projection pass; the panel key stays stable across a revision change.
- [x] Task V4-6: Phase V4 check and punch-in e2e `bd42ffe`
    - Evidence: on `bd42ffe` (2026-12-03) `npm run check` exit 0, 3,544 tests pass (7 skipped); `npm run e2e` PASS, no console or page errors, punch-in exports en and th each video+audio 1.921 s; `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en); `node tools/e2e/ux-gates.mjs` PASS (clicks 5, tab stops 7, per word 1, live regions 1).
    - Worker round 4 PASS: the playback test rejection came from render jobs that outlived their tests (tests now wait; Red 1); the 5 Studio live regions (Ingest language, project voice, status bar, Studio language, Studio announcer) became 1; Play edit moved into the player control row, so the transcript shows at 360×740; tab budget 7 (PM-reversible).
    - Orchestrator fixes: the shared `loudnessFilter` in `buildGeneratedStepArgs` (Red 1: the step used a second NaN guard); a Studio language change speaks through the one Studio announcer (Red 1).
    - Thai text: none new; the fake-ASR words copy the committed fixture sentence (`tools/e2e/walkthrough.mjs:800` at `1dd936e`).
    - Open: at widths under 400 px the collapsed player hides its time readout; the status bar stays silent while the Studio is open (the Studio announcer covers capture events).
    - Green dispatched 2026-12-03 to `openai/gpt-6-luna#high` (ra-quota first pick), new worker session.
    - Worker round 1 (no changes): a coverage table and one question. Orchestrator answer: the e2e uses the selection path from V4-8 for th and en with the fake ASR, with no database fixture. The card path stays covered by unit and component tests. While V4-8 runs, the worker adds the Thai animatic path and the Thai and English fake-ASR recording fixtures.
    - Worker round 3 FAIL 2026-12-03: the th and en punch-in path passes in `npm run e2e` (select, Punch in, quote, Hear, Insert, Play edit, edited export with 1 video + 1 audio stream within one frame, no console errors); the root cause of the animatic 404s was a stale animatic id after a project switch in `DeliverWorkspace.tsx` (Red 1, fixed). Open: an unhandled `ENOENT` from `playback.test.ts` in `npm run check`; the UX gate fails on 5 Studio live regions, no transcript lines at 360×740, and 7 tab stops (budget 6). The orchestrator replaced the worker's two-channel NaN guard in `buildGeneratedStepArgs` with the shared `loudnessFilter` (a mono input failed the AAC encoder) and accepted 7 tab stops (Play edit; PM-reversible). The other three items went back to the worker.
    - Worker round 2 PARTIAL 2026-12-03: the Thai storyboard → animatic → export path and the th and en fake-ASR recordings pass in `npm run e2e`; the punch-in steps wait behind a switch for V4-8. The orchestrator sent back a run-wide allowance for animatic 404s: find the root cause, and allow a 404 only in a narrow, explained window.
    - Full `npm run check`; `npm run e2e` Thai and English punch-in path with the fake provider; UX gate.
    - Measure - User Manual Verification 'Phase V4'.
- [~] Task V4-9: Sol review of Phase V4 (with V3-6)
    - Range `cdd75ef..bd42ffe` (V3 checkpoint to V4-6). One combined reviewer on `openai/gpt-6.2-sol#high` (correctness, security, UX/API), report-only, dispatched 2026-12-03. Audit `~/.cache/verbal-v4-review-r1.md`.
    - [x] Sol V4 review round 1 on `bd42ffe`: REJECT. 15 findings. High: F01 matched audio paths lack one containment check; F02 the matched asset is not checked by kind, provider and bytes in every consumer. Medium: F03 a repeat Hear of the same bytes fails; F04 Insert replay and the Hear binding sit outside the transaction; F05 the source coverage validator rejects legal moves and has no caller; F06 Play edit and plain export pass no scene to the cover resolver; F07 split covers restart and storyboard export normalizes the matched clip again; F08 sound match windows, room tone, fade and peak checks; F09 sequence duration and transcript origin omit generated items; F10 the panel has no client limit check or long-clip recovery and a short quote view; F11 Play edit state is not scoped to root, sequence and transcript version, and rejections bypass the error state; F12 plain export with generated items awaits the whole render in the handler; F13 Card Fix uses the decided attempt, not the playing one. Low: F14 prune serialization; F15 server-owned fields validated before the route drops them.
    - [x] Fix round 1, three workers by file area, dispatched 2026-12-03: A (`openai/gpt-6-luna#high`, new session) F01-F04, F08, F14, F15; C (`openai/gpt-6-luna#high`, V4-6 session) F06, F07, F12; B (`opencode-go/muse-spark-1.3-contributor#high`, V4-8 session) F05, F09-F11, F13.
      - B done 2026-12-03: F05 source-ordered `validateState` and a shared `checkPassage`; F09 generated duration, origin, marker and search label; F10 limits before quote, long-clip recovery (Edit text, Keep cached take), full quote details; F11 Play edit scoped to root, sequence, revision and transcript version, rejections show the sentence; F13 Fix from the playing attempt. Red 24; its scope 1,560 tests pass; e2e PASS. Thai in tests: only "สวัสดี", already in 24 committed files.
      - C round 1: F07 done; F06 open and the F12 test missing; sent back. A round 1: F03, F15 and the nested-transaction fix done; F01, F02, F04, F08, F14 partial; sent back with B's handoffs (`validateState` at save in `project-db.ts`, `checkPassage` in the Hear target check, the `sequence-api.ts` type error).
      - Committed `b57ddec`. Follow-ups: C's shared cover lookup read the compiled item (a keep-picture punch-in got the slide cover; tsc found it; Red 1, fixed); B narrowed `Target` in `cards.ts`; A's schema 6 migration for `room_tone` was reverted (spec data contract is schema 5), and `roomTone` sits in the Hear job result. Red: A 5+, B 25, C 3.
      - Evidence: on `b57ddec` (2026-12-03) `npm run check` exit 0, 3,602 tests pass (7 skipped); `npm run e2e` PASS (en and th punch-in exports video+audio 1.921 s, no console errors); `E2E_REQUIRE_ENGINE=1 npm run e2e:draft` PASS (th, en); UX gate PASS (clicks 5, tab stops 7, per word 1, live regions 1). No new Thai text.
    - [~] Sol V4 review round 2 on `b57ddec`, dispatched 2026-12-03. Audit `~/.cache/verbal-v4-review-r2.md`.

---

## Phase V5: Offline acceptance and docs
_Story refs: all three stories_

- [ ] Task V5-1: Thai and English offline journey
    - Files: `apps/web/server/e2e.test.ts`, `tools/e2e/voice-clone.mjs`, `tools/e2e/voice-clone.test.mjs`, `tools/e2e/walkthrough.mjs`, fixtures under `apps/web/server/__fixtures__/voice-clone/`.
    - Tests: storyboard → preview → recording → one punch-in → export for Thai and English; fake provider only; the export checks of the `verbal-video` skill; one PREVIEW card; one cover; exact undo; a cached rerun needs no quote.
    - Edge cases: rerun the same preview (all cached); resume after one failed beat.

- [ ] Task V5-2: Full gate
    - `npm run check`, the UX gate and `npm run e2e` with the fake provider. Record the commands and results in the plan task result.

- [ ] Task V5-3: Update the `verbal-video` skill
    - Files: `/home/daniebo/.agents/skills/verbal-video/references/narration.md` (outside this repository; owner-approved edit), `measure/lessons-learned.md`.
    - Content: the preview recipe, the punch-in recipe, the estimated batch quote rule, the live gate and the Thai check. No company-facing claim and no price.

- [ ] Task V5-4: Offline closeout
    - Sol acceptance of V1–V4. Close the track on the offline criteria. Live evidence is not a prerequisite.

---

## Deferred owner backlog (not a gate)

These tasks stay `[b]` and never block the fake-provider closeout.

- [b] Task D-1: Live timing probe and smoke
    - deferred:pm; owner Daniel. Requires explicit written approval of the model, the rate and the first-use fee.
    - The probe runs once per language and records `speech_live_languages` with its `probe_id`. A language without that row is not live-eligible.
    - The Thai text needs Daniel's Thai check before it leaves the machine, and its exact hash is stored in `speech_live_texts`. The smoke test uses the same approval; there is no bypass.
    - One live request per language with the real voice; verify the final aggregate, the word times and the audio. One short preview and one punch-in per language.
    - A failed timing check turns live preview off for that language and adds a new decision (local alignment or a changed provider). No worker starts this task.

- [b] Task D-2: Thai review and public/release gate
    - deferred:pm; owner Daniel. Thai text leaves the machine only after the Thai check. Any public or release material still needs the existing public/release gate. Neither is part of this track's offline acceptance.
