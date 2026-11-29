# Spec review: Voice Clone Preview and Punch-In

## Round 1 — Sol (`openai/gpt-6.2-sol`), 2026-11-30

**Baseline:** `290fb0a699a550acaeb8509e1765918c93637d80` (`runs/voice_clone_20261129/spec-review-290fb0a.json`).
**Verdict:** REJECT before Red. 12 Blockers, 2 Major. Report-only; Sol changed no files.

The orchestrator applied every finding on 2026-11-30. The table gives the place of each fix.

| Finding | Severity | Fix in `spec.md` / `plan.md` |
|---|---|---|
| F1 Quote and confirmation | Blocker | D2: server batch quote bound to project, voice, model, ordered parts, characters, price and USD; owner pricing; voice consent; 15-minute expiry; one use; `confirmationId` idempotency; confirm rechecks; concurrent `request-in-progress`; `charge_state`; live off by default; no automatic retry; halt on unexpected usage. Contracts. Schema 5. V1-3, V3-1. |
| F2 Provider contract and word timings | Blocker | D1: complete types, model and config source, explicit `th`/`en`, `auto` refusal, defaults, cancellation, `estimateCost` reuse, MP3-to-WAV decode, microsecond timestamps, fake provider id. D4: documented final aggregate, validation list, offline fixtures, no ASR, no invented timing, live check separate. V1-1. |
| F3 Cache, assets and atomic publish | Blocker | D5: request key vs byte asset, provider identity, `speech_requests`/`speech_assets`, temp-write-sync-rename then one transaction, byte check, same-key serialization, retained ready parts, orphan kept, prune keep list. V1-3. |
| F4 Schema 5 and preview identity | Blocker | D6: preview identity over script revision, settings hash and request keys; `preview_sources` pointer; preview transcript; atomic publication; stale job discards publication only; `source: "preview"` read; activation refusal; no silent sharing. Schema 5. V1-2, V3-2. |
| F5 Anchor and cue schema | Blocker | D7: storyboard schema 2, `BeatAnchor` with `scriptRevision` and optional zero-based token indexes; context defaults; `alignScriptTokens`; full resolution table; stale and locked behavior; deterministic schema 1 parse; in-memory word binding; beat-token cues. V2-1 to V2-3. |
| F6 One snapshot contract | Blocker | D8: optional `MediaContext` for preview, export, resolve, look and comments; absent context keeps the active recording; `expectedVersion` unchanged; locked and disabled rules; full-frame preview layout; PREVIEW card at 2.0 s; one timeline; comments refused in a preview. V2-4, V3-3. |
| F7 Generated item and punch-in | Blocker | D9: full `Generated` and `punchIn` types; target order and one passage; deterministic IDs; `punchInId` markers; server-owned duration, words and cover source; coverage invariant; one transaction and history. D10: every consumer and explicit refusals. V4-1, V4-2. |
| F8 Limits and duration | Blocker | D11: `countWords` 25 and one `splitBeats` sentence before payment; Thai rule; empty text; 30 s selection; post-synthesis 10 s refusal that keeps the paid cache and offers shorter text. V4-3, V4-4. |
| F9 Export and playback paths | Blocker | D10: plain export, storyboard export, playback, slices, cut, restore replacement, move, swap, gap, selection, search, retranscription, prune and missing asset. D12: one cover policy for every path; keep-picture muted source video with last-frame freeze. D13: dB arithmetic, room-tone level, bounded fades, unchanged duration. V4-2, V4-3, V4-5. |
| F10 Card fix mapping | Blocker | D14: one unique short passage; number and name substitution; missing or ambiguous name disables; separate errors disable; binding to card, sequence and transcript; revalidation in one transaction; Keep deletion; Undo and Redo. V4-4. |
| F11 Route and job contracts | Blocker | Contracts: quote, confirm, hear, ops, preview build, preview, export, media; batch parts; cache-hit paths without a quote; one exact operation; job kinds `speech` and `preview`; status; cancellation; stale result; missing key or asset; restart; Hear cache writes. V1-4, V4-3. |
| F12 Plan detail | Blocker | Plan: every task lists files, direct callers and tests. Schema, provider fixtures, pure operations, routes, preview and export consumers and browser tests are separate. Each phase ends with the full check and old-path tests. V1-1 to V5-2. |
| F13 Baseline and reuse | Major | Overview "Today" names the Script-First snapshots, attempt ranges, language and cards, and the missing synthetic preview. D1 reuses `ProviderOptions`, `AiError` and the `estimateCost` pattern; no second lifecycle. |
| F14 Offline vs live | Major | Track acceptance closes on the fake provider. Plan has a `Deferred owner backlog` with D-1 and D-2, not a phase gate. Thai review and the public/release gate stay separate. A live timing failure turns live use off and records a new decision. |

## Round 1, second pass — orchestrator corrections, 2026-11-30

The parent review found seven groups of contradictions in the first fix pass. The second pass changed only `spec.md`, `plan.md` and this file.

| Group | Correction | Place |
|---|---|---|
| 1. Preview quote | One batch quote with ordered `speech_quote_parts`; each missing part pays its own first-use fee; all-cached path has no quote; confirm rechecks live flag, pricing revision, voice consent and exact context; no "free" retry; quote is an estimate bound, not a usage guarantee; actual above quote halts. | D2, Contracts, schema, V1-3, V3-1 |
| 2. Provider media and proof | Streaming MP3 hex aggregate decoded locally to WAV PCM; timestamps converted with microsecond precision; fake provider id `fake` and hard cache isolation; valid request JSON; text under 10,000. | D1, D4, D5, schema, V1-1 |
| 3. Preview identity and editor script | Durable `editor_scripts` row before the first take; preview identity over script revision, settings hash and request keys; stale job discards publication only and deletes nothing; identical bytes with different inputs never share a transcript or pointer. | D6, schema, V1-2, V3-2 |
| 4. Anchor migration and context | Schema 1 parse is deterministic and writes nothing; token defaults come from the resolver context; word anchors bind in memory without changing the read-only version; absent context keeps the active recording. | D7, D8, V2-1 to V2-4 |
| 5. Generated items and audio | Removed markers carry `punchInId`; Restore refuses only while a replacement remains; `coverSourceSeconds` is persisted; generated words stay asset-local and validate against the full asset; projection uses midpoints and item-scoped keys; one cover policy for plain export, storyboard export and playback; D13 uses dB arithmetic and bounded fades. | D9, D10, D12, D13, V4-1 to V4-5 |
| 6. Card fix | Exactly one unique short passage; number or unique name substitution; missing or ambiguous name disables; two or more separate errors disable; one punch-in closes the card, so no repeated action is claimed. | D14, V4-4 |
| 7. Deferred backlog and deletion | Live, Thai and public tasks are a deferred backlog, not a gate. Orphan and stale files are kept without explicit owner approval. | Plan backlog, D5, D6, V5 |

**Choices the orchestrator made where the review left a choice open:**
- A quote is an estimate bound under the owner-approved pricing. The recorded provider usage is separate, and a cost above the quote halts the batch.
- A preview source is identified by its inputs, not only its bytes.
- A schema 1 word anchor binds in memory for valid IDs and does not change the canonical version. Only an explicit save persists it.
- Keep-picture is one muted source-video rule with last-frame freeze. It is never an audio-bearing still.
- A card fix needs exactly one unique short passage. A beat with separate errors is fixed manually.
- The sound match renders once before Insert. The export plays the matched asset unchanged.

## Round 2 — Sol (`openai/gpt-6.2-sol`), 2026-11-30

**Baseline:** `001d9950cae59e9748afeb9df9452127f7a696c8` (`runs/voice_clone_20261129/spec-review-001d995.json`).
**Verdict:** REJECT before Red. Nine findings remain: F1, F3–F7, F9–F11. F2, F8 and F12–F14 are withdrawn. Report-only; Sol changed no files.

The orchestrator applied every remaining finding on 2026-11-30. The table gives the place of each fix.

| Finding | Fix in `spec.md` / `plan.md` |
|---|---|
| F1 Quote context, key reservation, live eligibility | D2: quote stores purpose, canonical context JSON/hash, script revision and settings hash; distinct parts reserve each key once; ordered beat list shares repeated parts; ready-after-quote reduces the charge; lost cached part needs a fresh quote; missing usage gives `unknown` and stops; confirm rechecks live flag, pricing, consent, language probe and Thai text hash. Contracts, schema, V1-2 to V1-4, V3-1. |
| F3 Preview identity hash | D2 separates `ordered_keys_hash` from `quote_hash`; D6 identity includes ordered keys, beat keys, bytes hash and timing hash. A rebuild with new bytes or timings gets a new source. Data, V1-3, V3-2. |
| F4 Canonical beat snapshot | D6 uses the same `snapshot_json` serialization as `take-api` and `ProjectDb.recordTakeUpload`; a new planned preview always uses the current editor snapshot; recorded resolution uses the take snapshot. Data, V1-2, V3-1. |
| F5 Resolver completion | D7 adds unmatched end fallback, ambiguous multiple attempts, reversed intra-beat bounds, cue revision scope and replaced-token unresolved behavior. V2-3. |
| F6 Preview output time | D8 uses the same frame-rounded timeline for preview and export, includes the 2.0 s card first and maps preview output frames through the card and brand frames. V2-4, V3-3. |
| F7 Restore and paragraph rules | D9/D10 share `restoreEligibility` between restore and swap; refuse disjoint targets with kept material between; refuse a paragraph break inside a punch-in-replaced marker. V4-1, V4-2. |
| F9 Compiled generated identity | D9/D10 add `CompiledGenerated` with item identity, resolved cover and `visualOffsetSeconds`; split keeps cover and offset; cut pieces use coherent offsets; D13 uses finite fallbacks. V4-1, V4-2, V4-5. |
| F10 Card reason priority | D14 gives number/name priority over `no-good-attempt`, disables on multiple playing attempts, and states an effective Swap closes the card until Undo. V3, V4-4. |
| F11 One paid entry and Hear identity | D2/Contracts make confirm the only paid entry; Hear and build are ready-only local jobs; `hear_records` binds project, source, sequence, transcript version, revision, targets, card, text, settings and asset. Data, V1-4, V4-3. |

**Results:** F2, F8 and F12–F14 stay closed. No new finding IDs were added.

## Round 3 — Sol, 2026-11-30

**Verdict:** REJECT on `f88e3d0`. F3–F5, F7, F9 and F10 are resolved. F1, F6 and F11 remain partial. No new findings. Evidence: `measure/runs/voice_clone_20261129/spec-review-f88e3d0.json`.

- F1: D2 and the schema now store the confirmed amounts for each distinct part and the batch. Actual costs are compared against both amounts before the next send. V1 tests cover a reduced confirmation amount.
- F6: V2 and V3-3 now count the PREVIEW card once in the complete plan. V2-4 compares the same output frame in preview, resolve and export.
- F11: Hear requires the current `transcriptVersion` before target resolution or job creation. Insert requires `op.transcriptVersion` and `op.heardSettingsHash` and compares both with the prepared context. V4 tests cover both failures.

## Round 4 — Sol, 2026-11-30

**Verdict:** ACCEPT on `65aff34`. F1, F6 and F11 are resolved. All 14 findings are closed. Evidence: `measure/runs/voice_clone_20261129/spec-review-65aff34.json`. Offline implementation can start. Live work remains deferred.

**Provider documentation evidence (2026-11-30):** The parent read [MiniMax's synchronous speech API documentation](https://platform.minimax.io/docs/api-reference/speech-t2a-http.md). It documents `speech-2.8-hd`, streaming word subtitles, millisecond timestamps and the final `data.subtitles` aggregate. It also documents the final aggregate audio and usage fields. This is evidence of the documented contract, not a measured Thai or English response. No synthesis request was sent.
