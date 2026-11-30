# Spec: Voice Clone Preview and Punch-In

**Track:** `voice_clone_20261129`
**Type:** feature (story-shaped)
**Created:** 2026-11-29
**Revised:** 2026-11-30 (Sol rounds 1 and 2; see `spec-review.md`)
**Order:** after `script_first_20261128` (Daniel, 2026-11-29).
**Source:** Daniel, 2026-11-29: "We have my voice clone. I want to use it for two things: 1. previews of the planned video before webcam recording; and 2. spot ("punch in") edits." Choices on 2026-11-29: animatic preview; cover a punch-in automatically; words and short phrases only; after Script-First.

## Overview

**Sprint goal:** Before recording, the creator sees and hears the planned video. The creator's cloned voice reads the script, and the storyboard plays with its slides and templates. After recording, the creator fixes a wrong word or phrase without a new take. The cloned voice says the correct text, and a cutaway covers the picture while it plays.

**Today (corrected baseline, 2026-11-30):** Script-First already stores a script snapshot, its revision, the take language, attempt ranges and review cards (`project.db` version 4; `packages/takes`). The storyboard anchors to transcript words and needs a recording to play (`packages/storyboard` schema 1; `computeSceneSlices`). Narration with the clone works only outside the app (`~/.cache/voice-clone/mm_tts.py`, the `verbal-video` skill). The product has no speech generation, no synthetic source and no preview pointer. `packages/ai` already has `ProviderOptions`, `AiError` and the local `estimateCost` pattern (`videos.ts`); reuse them. A wrong number in a take needs a new take or a cut.

**Main user:** Daniel, a scripted Thai and English creator with a MiniMax voice clone (example ID `moss_audio_30c60331-eb22-11f1-a529-aac3beb84f85`).

## Decisions

### D1. One speech provider contract

`packages/ai` adds the only speech provider contract. No vendor code lives outside `packages/ai` (Architectural Mandate). Tests use a fake provider.

```ts
export type SpeechLanguage = "th" | "en";   // "auto" is never sent to a provider

export type SpeechEmotion =
  | "happy" | "sad" | "angry" | "fearful" | "disgusted"
  | "surprised" | "calm";

export type SpeechSettings = {
  model: string;        // default "speech-2.8-hd"
  speed: number;        // 0.5..2, default 1
  volume: number;       // above 0 and at most 10, default 1
  pitch: number;        // -12..12, default 0
  emotion?: SpeechEmotion;  // absent means the provider chooses
};

export type SpeechRequest = {
  text: string;              // trimmed, NFC, 1..9999 Unicode code points (docs: under 10,000)
  voiceId: string;
  language: SpeechLanguage;
  settings?: Partial<SpeechSettings>;
};

export type SpeechWord = { text: string; startSeconds: number; endSeconds: number };

export type SpeechResult = {
  /** Decoded WAV PCM, 44.1 kHz mono. The adapter decodes the provider's MP3 locally. */
  data: Uint8Array;
  mediaType: "audio/wav";
  model: string;
  voiceId: string;
  language: SpeechLanguage;
  settings: SpeechSettings;   // fully resolved, defaults applied
  durationSeconds: number;    // from ffprobe of the decoded WAV
  words: SpeechWord[];        // from the documented final aggregate, never invented
  usageCharacters: number | null;
  voiceFeeIncurred: boolean;  // usage_voice_count > 0
  traceId: string | null;
};

export interface SpeechProvider {
  readonly id: "minimax" | "fake";
  /** Local only, never a network call. The caller supplies owner-approved pricing. */
  estimateCost(request: SpeechRequest, pricing: SpeechPricing): number;
  synthesize(request: SpeechRequest, options?: ProviderOptions): Promise<SpeechResult>;
}
```

- `ProviderOptions` supplies `signal` and `onProgress`. `AiError` stays the error type; the store maps `invalid-response` to the specific codes in D4. The adapter refuses an emotion that the configured model does not document.
- `SpeechPricing` is `{ currency: "USD"; revision: number; usdPerCharacter: number; firstUseFeeUsd: number }`. It comes from the `speech_pricing` row (D2), never from a hardcoded rate. No pricing row means no live quote.
- **Provider identity.** The real adapter has `id: "minimax"`. The test adapter has `id: "fake"`. The provider ID is part of every request key and every cache row. The store refuses a `fake` row when live mode is on. A fake audio file can never be served as live audio.
- **Model and endpoint.** `POST https://api.minimax.io/v1/t2a_v2` (base URL from `MINIMAX_BASE_URL`). Model from `SPEECH_MODEL`, default `speech-2.8-hd`. Key from `MINIMAX_API_KEY`. A missing key gives `not-configured` at quote time.
- **Exact request.** The adapter sends only these fields. This example is for English; Thai sets `"language_boost": "Thai"`.

  ```json
  {
    "model": "speech-2.8-hd",
    "text": "<exact quoted text>",
    "stream": true,
    "stream_options": { "exclude_aggregated_audio": false },
    "language_boost": "English",
    "voice_setting": { "voice_id": "<project voice>", "speed": 1, "vol": 1, "pitch": 0 },
    "audio_setting": { "sample_rate": 44100, "bitrate": 128000, "format": "mp3", "channel": 1 },
    "subtitle_enable": true,
    "subtitle_type": "word"
  }
  ```

  The adapter sends no `output_format` (streaming returns hex only), no `pronunciation_dict`, no `text_normalization_mode`, and no undocumented field. `emotion` is added to `voice_setting` only when the caller sets it.
- **MP3 to WAV.** The provider streams MP3 hex. The last packet holds the complete aggregate. The adapter decodes that aggregate with FFmpeg to WAV PCM at 44.1 kHz mono. That WAV is the cached asset and the `SpeechResult.data`. The adapter does not store the provider MP3.
- **Timestamps.** The docs give numeric milliseconds, not necessarily integers. The adapter converts with `Math.round(ms * 1000) / 1_000_000` seconds, so microsecond precision survives. It never rounds to whole milliseconds first.
- **Language.** `language_boost` is `"Thai"` for `th` and `"English"` for `en`. The speech request must carry `th` or `en`. A request with `auto` is refused with 422 `language-required`. The panel asks for a language when the project language is `auto`; it never detects and never falls back. The project language fills the default choice. The chosen language is stored on the quote and the request key.
- **Settings defaults.** `model: speech-2.8-hd`, `speed: 1`, `volume: 1`, `pitch: 0`, no emotion. A preview beat may override `emotion` and `speed`; the override is part of that beat's request key. The values are stored in `speech_quote_parts.settings_json` and the beat list, not in the take script.
- **Cancellation.** The job registry's `AbortSignal` reaches `fetch`. An abort before the request is sent costs nothing. An abort after the request is sent may still be billed; the request row records `charge_state: "unknown"` (D2).
- **Reuse.** `estimateCost` follows `VideoProvider.estimateCost`: pure and local. No second provider lifecycle and no provider SDK.

### D2. Quote, confirmation, pricing and the live gate

No uncached paid call runs without a server quote and one confirmation of that exact quote. The server owns the price, the keys and the idempotency.

- **Live is off by default.** `SPEECH_LIVE` must be `1`. An owner must also store a `speech_pricing` row, a `speech_live_languages` row for the language model, and the project's own-voice consent. Thai also requires the exact text hash of every distinct part in `speech_live_texts`. Otherwise an uncached request answers 409 `live-disabled`, 409 `pricing-missing`, 409 `voice-consent-missing`, 409 `language-not-approved` or 409 `text-not-approved`. A cache hit needs none of these. A pricing row is a rate, not blanket spend consent. A language becomes eligible only after the owner runs the one-time offline-to-live timing probe and records its `probe_id`. The Thai check approves the exact Thai text, before the send. There is no smoke-test bypass. The owner writes the pricing row with `npm run speech:pricing -- --model ... --rate ... --fee ... --approved-by ...`. Owner commands also record `speech_live_languages` and `speech_live_texts`. No UI and no HTTP route can change pricing or eligibility. The fake provider needs no live flag, pricing, consent or approval.
- **Character count.** `characters = Array.from(text.normalize("NFC")).length` of the exact text that will be sent, after trimming the ends. The count includes spaces and punctuation. The text must be under 10,000 code points. The app calls the count "characters to speak" and never claims it equals the provider's `usage_characters`.
- **Quote is a bound, not a bill.** `partPriceCents = Math.ceil(characters * usdPerCharacter * 100 + firstUseFeeUsd * 100)`. Each distinct **missing** part includes the first-use fee. The batch `priceCents` is the sum of the missing parts; `priceUsd = priceCents / 100`. The provider may charge the fee once. The quote is the app's estimate under the owner-approved pricing, not a guarantee of the provider's `usage_characters`. It stores the pricing `revision`, the model, the rate and the fee. `breakdown_json` lists each distinct part and the totals.
- **Purpose and context.** A quote stores `purpose` (`punch-in` or `preview`), canonical `context_json` and `context_hash = sha256(canonicalJson(context))`. A preview context holds `projectId`, `scriptRevision`, `settingsHash`, `language`, `voiceId`, `model` and the ordered beats. A punch-in context holds `projectId`, `sequenceId`, `expectedRevision`, `transcriptVersion`, `targets` and the optional `card`. Canonical JSON sorts keys, writes no spaces and uses UTF-8.
- **Distinct parts and repeated beats.** `speech_quote_parts` holds one row per **distinct** request key: exact `text`, exact `settings_json`, `characters`, `price_cents`, `cached`, `asset_id` and `duration_seconds`. `speech_quote_beats` holds the ordered beat list: `ordinal`, `beat_id`, `request_key`. Repeated beats share one part and are billed once. `part_count` counts distinct parts; `beat_count` counts beats. The batch is reconstructible from these rows.
- **Key hashes.** `ordered_keys_hash = sha256(canonicalJson(ordered distinct request keys))`. It contains no cache flags. `quote_hash = sha256(canonicalJson(ordered distinct [request_key, cached]))` includes the cache flags and guards the exact priced batch.
- **Quote header.** `speech_quotes` stores `project_id`, `purpose`, `kind`, `voice_id`, `model`, `language`, `context_json`, `context_hash`, `script_revision`, `settings_hash`, `characters`, `part_count`, `beat_count`, `ordered_keys_hash`, `quote_hash`, `pricing_revision`, `voice_consent_at`, `price_cents`, `currency`, `expires_at` and `breakdown_json`. `characters` is the sum of the distinct part characters. It is valid only for that project and that exact context and batch.
- **Reserve once.** The quote transaction reserves every distinct missing key exactly once by inserting a `reserved` `speech_requests` row when absent. A key already `ready` is `cached`. A key already `running` answers 409 `request-in-progress`; the quote does not reserve it twice. A key already `reserved` by another quote may be shared. A second quote never authorizes a second call for the same key.
- **All-cached path.** When every distinct key is `ready` and passes the byte check (D5), the quote route answers 200 `{ cached: true, parts: [...] }`, creates no quote and asks for no confirmation.
- **Confirm is the only paid entry.** A quote expires 15 minutes after it is made. `POST /api/speech/confirm` consumes the quote and starts one paid generation job for its exact batch. It sets `consumed_at`, `confirmation_id` and `job_id` in one transaction. `hear` and `preview/build` never synthesize. Before the job it rechecks `SPEECH_LIVE`, the pricing `revision`, `voice_consent_at`, the language/text approvals, `context_hash`, `quote_hash` and the exact keys. A changed flag, price, consent, approval or context answers 409 `quote-stale`.
- **Ready after quote.** At confirm the server recounts the distinct parts. A part that became `ready` after the quote costs nothing; the confirmed amount is the sum of the still-missing parts. It is never more than `price_cents`. If every part is ready, confirm starts no job and returns the ready parts with a zero charge. If a part that was `cached` at quote time is now missing or corrupt, the quote is stale: confirm refuses `quote-stale` and the creator needs a fresh quote. A reserved part that became `failed` with an unknown or charged state also needs a fresh quote.
- **Usage absent.** If the provider returns no `usage_characters`, the request records `charge_state: "unknown"`, `cost_usd = NULL`, stops the remaining batch and asks the owner to check the provider. It never guesses a cost.
- **Concurrency and idempotency.** One request key runs at most once at a time. A second confirmation for the same key answers 409 `request-in-progress`. A second confirmation with a different `confirmationId` on a consumed quote answers 409 `quote-used`; an expired quote answers 409 `quote-expired`. A repeat of the same `confirmationId` returns the same job and status. One confirmation owns one batch and one job.
- **Partial failure.** Each distinct part is its own request row. A finished part stays `ready`; a later quote marks it `cached` and prices it at 0. A failed part keeps `charge_state`:
  - `none`: the app recorded no send. A retry still needs a new quote and confirmation; the app makes no claim that synthesis is free.
  - `charged`: the provider answered success but publication failed. A retry is a new paid call and needs a new quote and confirmation.
  - `unknown`: the request may have been billed. The app never retries automatically. A retry needs a new quote and confirmation.
- **No automatic live retry.** The job makes one provider attempt per part. Every retry is an explicit creator action with a new quote and confirmation.
- **Cost report.** At confirmation, store `confirmed_price_cents` on the batch and on every distinct part. A ready part has a confirmed amount of zero. After success, the request row stores `usage_characters`, `cost_usd` and `voiceFeeIncurred` under the confirmed pricing revision. Convert reported usage to cents with the same rounding rule as the quote. Compare the actual cost of each part with that part's confirmed amount. Compare the sum of actual costs with the confirmed batch amount, not the original quote. Before each subsequent send, check both bounds and the remaining reserved amount. If either bound is exceeded, record `unexpected-usage`, stop the batch before the next paid call and ask the owner to review. Missing usage also stops the batch. The UI shows the quote and the confirmed amount before the call, and the recorded amount after it.

### D3. The creator's own voice only

The voice ID is `project.voice_id`, set by the creator in project settings. Saving the voice requires the creator to accept the sentence "Use only your own voice. This app does not clone voices." The acceptance stores `project.voice_consent_at` with the time. A missing voice refuses a quote with 422 `voice-missing`; a missing consent refuses it with 409 `voice-consent-missing`. The app offers no voice cloning, no voice upload and no voice library. The example ID in this document is an example, not a default.

### D4. Word timings from the documented final aggregate

The adapter requests `subtitle_enable: true` and `subtitle_type: "word"` with `stream: true`. It reads the **last packet** (`data.status === 2`) in this order:

1. `base_resp.status_code` must be `0`; otherwise the provider code and `status_msg` become the error.
2. `data.subtitles` must be a non-empty array. Each entry is one segment: `text`, `text_begin`, `text_end`, `time_begin`, `time_end`, `timestamped_words`.
3. Each word has `word`, `word_begin`, `word_end`, `time_begin`, `time_end`. The docs give numeric milliseconds, not necessarily integers. The adapter converts with `Math.round(ms * 1000) / 1_000_000` seconds, so microsecond precision survives. It never rounds to whole milliseconds first.
4. `data.audio` must be a non-empty hex string. The request leaves `exclude_aggregated_audio` false, so the last packet holds the complete audio. The adapter decodes only that aggregate and ignores earlier chunks. The MP3 aggregate is decoded to WAV PCM at 44.1 kHz mono.
5. `extra_info.audio_length` (milliseconds) is a cross-check. `ffprobe` of the decoded WAV is the stored duration. A difference above 100 ms refuses the result.

Validation before any publication:

- at least one segment and one word; every `word` is non-empty;
- `0 <= time_begin <= time_end`; segments do not decrease; words within a segment do not decrease;
- the last word end is at most the audio duration plus 50 ms;
- `word_begin < word_end`, and each offset lies inside its segment `text` when the provider text is consistent; an inconsistent offset is ignored, not clamped;
- no word or segment appears twice by `(time_begin, time_end, word)`.

A missing final packet, missing `data.subtitles`, missing `data.audio`, or any failed check refuses the result. The error is one sentence with a next step. The adapter never invents a timing, never evenly spaces words, never runs cloud ASR and never fetches `subtitle_file`.

**Offline proof.** `packages/ai/src/speech/__fixtures__/` holds two saved documented-shape responses: `th-final.json` and `en-final.json`, plus their short audio files. Tests prove the parser, the units and the validation for both languages. These fixtures prove the parser contract only. They are not evidence of live performance. A live timing check is a separate owner-gated task (F14). If that check fails for a language, live preview for that language is deferred and a new decision records local alignment or a changed provider. Preview stays available with the fake provider in tests.

### D5. Request cache, byte assets and atomic publication

Two identities, never one:

- **Request key** = `sha256("speech-v1\n" + canonicalJson([provider, model, voiceId, language, text, speed, volume, pitch, emotion]))`. `canonicalJson` sorts keys and writes no spaces. The key names the request. It never names the bytes.
- **Asset ID** = `sha256(bytes)` of the stored audio file. Different requests can return the same bytes; both rows point at one file.

Storage:

- `speech_requests` holds the request key, the exact text, the resolved settings, the status, the charge state, the asset ID, the duration, the words JSON, the provider trace and the cost. The table is in `project.db` (see Data).
- `speech_assets` holds the byte asset ID, its `provider` (`minimax` or `fake`), its `kind` (`provider` or `matched`), its relative path `assets/speech/<assetId>.<ext>`, the media type, the duration, the sample rate and the channels.
- The file is written to `assets/speech/.<assetId>.part`, synced, and renamed. Only then does one database transaction insert the asset row and set the request to `ready`. A crash leaves an orphan file. The app reports an orphan and keeps it. It never deletes an orphan automatically; deletion needs an owner-approved prune.
- **Bytes check.** A cache hit requires the provider to match, the file to exist and its sha256 to equal the stored asset ID. A missing or corrupt file sets the request to `failed` with `error_code: "asset-missing"`. If `charge_state` was `charged`, a rebuild needs a new quote and confirmation. A lost paid asset is never silently replaced by a new charge.
- **Serialization.** The `reserved` or `running` row is the lock. A quote inserts `reserved` rows in its transaction. Confirm changes `reserved` to `running` with `BEGIN IMMEDIATE`; a quoted failed part moves to `running` after its new quote. A row already `running` returns 409 `request-in-progress`. Before each send, the job atomically claims its exact part and sets `sent_at`. A repeated claim refuses. A new confirmed attempt resets `sent_at`. On the first project access in a server process, recovery marks interrupted rows failed and excludes active registry jobs. A sent row records `unknown` and `interrupted`; an unsent row records `none` and `not-sent`. A `reserved` row is reusable once every quote that names it has expired or been consumed.
- **Retention.** A `ready` request and its asset are permanent cache entries. Pruning never deletes a speech asset that any `speech_requests` row, any effective sequence revision or any preview pointer names. `planAssetPrune` takes those asset IDs as a keep list. Deleting speech cache rows needs explicit owner approval and is out of scope.
- **Owner.** `apps/web/server/speech-store.ts` owns request keys, quote and confirmation, publication and the byte check. `packages/core` owns the tables. No route or React component computes a key. This is a distinct store from `AssetStore`. It reuses the write-temp-rename pattern, not the `assets/generated` record shape.

### D6. Preview source and preview pointer

"Preview with my voice" builds one synthetic source per project. It never becomes the recording source.

- **Editor script snapshot.** Before the first take, the script editor saves a durable snapshot. The canonical snapshot is the same one a take stores: `snapshot_json = JSON.stringify(splitBeats(script_text).map((beat) => ({ beatId: beat.id, text: beat.text })))`, and `script_revision = sha256(snapshot_json)` on its UTF-8 bytes. `ProjectDb.recordTakeUpload` hashes exactly that JSON. `splitBeats` runs without a language; language changes only `wordCount`, which the snapshot does not store. `editor_scripts` holds `project_id`, `script_text`, `snapshot_json`, `script_revision`, `speech_settings_json`, `settings_hash = sha256(canonicalJson(settings))` and `updated_at`. `POST /api/script` accepts an optional `settings` and returns `{ scriptRevision, settingsHash }`. It writes the row and `script.md` under the project lock. A shared pure `scriptSnapshot(text)` in `packages/takes` makes the editor and `take-api` use the identical serialization. A missing row reads `script.md` once and stores it. A script save may clear the text; store the empty snapshot `[]`. A text-only save keeps the current speech settings. Preview quote and build refuse an empty snapshot with 422 `empty-script`.
- **Build.** A new planned preview always uses the **current saved editor snapshot**, even when an earlier take exists. Recorded resolution uses the take's snapshot. The job resolves one voice and one settings object, with the optional per-beat `emotion` and `speed` overrides. The preview request quotes the whole batch; the confirm job generates each distinct part through D5. `preview/build` only joins ready parts. Parts are joined in beat order with 0.7 s of silence between beats. The join is sample-exact WAV PCM at 44.1 kHz mono.
- **Loudness.** The joined file is gain-normalized to -16 LUFS (integrated) with FFmpeg `loudnorm` in linear mode. The job probes the result. A duration difference above 1 ms from the sample-exact sum refuses publication, because word times depend on it.
- **Transcript.** Word times come from each beat's `SpeechResult.words`, shifted by that beat's exact offset in the joined file. Words are stored as one transcript version with `engine: "minimax-t2a-v2"` for the real provider and `"fake-t2a"` for the fake provider, with the chosen language. No ASR runs.
- **Identity.** Four separate hashes: `ordered_keys_hash = sha256(canonicalJson(ordered distinct request keys))` (no cache flags), `beat_keys_hash = sha256(canonicalJson(ordered [beatId, requestKey]))` (order and repeats), `bytes_hash = sha256(joined bytes)`, and `timing_hash = sha256(canonicalJson(words))`. The preview identity is `sha256("preview-v2\n" + scriptRevision + settingsHash + orderedKeysHash + beatKeysHash + bytesHash + timingHash)`. The source row has `origin: "preview"`, `mode: "copy"`, `has_video: 0`, `has_audio: 1`, `content_hash = "preview:" + previewIdentity`, and `media_hash = bytes_hash`. A rebuild with the same inputs but different bytes or timings gets a new immutable source. Identical inputs, bytes and timings reuse one source.
- **Pointer.** `preview_sources` has one row per project: source, sequence, transcript version, `script_revision`, `settings_hash`, `ordered_keys_hash`, `beat_keys_hash`, `bytes_hash`, `timing_hash`, `preview_identity`, the immutable `snapshot_json` the job read and the time. A new preview replaces the row in one transaction.
- **Publication.** Files and the transcript are ready before the pointer write. One transaction inserts the source and its one-clip sequence when they are new, inserts or reuses the transcript version, and writes the pointer. An existing preview source with the same identity reuses its transcript version. Before that transaction the job compares the current editor `script_revision` and `settings_hash`. A mismatch discards publication and reports 409 `stale-preview-script`. A stale job leaves the previous pointer unchanged. It never deletes shared provider assets, user files or old preview files. Files it wrote stay in its own job cache for an owner-approved prune.
- **Access.** `readProjectSequence(root, { source: "preview" })` reads the pointer and its source. No caller falls back to the active recording. A project without a pointer answers 404 `no-preview`. `source: "active"` (or no selector) keeps today's behavior. The storyboard preview with no selector still reads the active recording (D8).
- **Activation refusal.** `setActiveSource` and `activateTakeSource` refuse a source with `origin: "preview"` with 422 `preview-not-a-recording`. A preview source never fills `project.active_source_id`.
- **Label.** The UI calls it "Preview (synthetic voice)" in the timeline, the player, the export dialog and the exported card.

### D7. Script-anchored scenes and cues (storyboard schema 2)

A scene may anchor to a script beat and a token inside that beat. A zero-based `tokenIndex` uses the same `tokenize` as Script-First, so Thai and English counts agree with `countWords`.

```ts
export const STORYBOARD_SCHEMA_VERSION = 2;

export type WordAnchor = {
  kind: "words";
  sourceId: string;                 // "" until a migrated anchor is bound
  transcriptVersion: number;        // 0 until a migrated anchor is bound
  startWordId: string;
  endWordId: string;
};

export type BeatAnchor = {
  kind: "beats";
  scriptRevision: string;            // the snapshot the anchor was made in
  startBeatId: string;
  endBeatId: string;
  startTokenIndex?: number;          // absent means 0
  endTokenIndex?: number;            // absent means the last token of endBeatId
};

export type Scene = {
  // ...today's fields...
  anchor: WordAnchor | BeatAnchor;
};
```

**Token defaults.** `parseStoryboard` never invents a token index. It only checks that a present index is a non-negative integer. The resolver fills an absent `startTokenIndex` with 0. It fills an absent `endTokenIndex` with the last token index of `endBeatId`, computed from the context's script snapshot and `tokenize`. The defaults therefore depend on the language and the snapshot, not on the parse.

**Token mapping.** `packages/takes/src/align.ts` exposes `alignScriptTokens(beats, words, options)`. It returns, per beat, the alignment steps as `{ tokenIndex, takeWordIds, startSeconds, endSeconds, matched }`, using the existing Needleman-Wunsch steps, joins and number steps. `tokenIndex` counts `tokenize(beat.text, language)` in order, from zero.

**Resolution rules.** One pure function, `resolveBeatAnchor(anchor, context)`, returns `{ ok: true, startSeconds, endSeconds }` or `{ ok: false, reason }`. `context` holds the script snapshot, its revision, the transcript version, the projection and the chosen attempt.

| Case | Result |
|---|---|
| Anchor revision equals the context script revision, both tokens matched | Resolve to the first take word of the start token and the last take word of the end token. |
| One script token matches 2–4 take tokens (a join) | Use the first take word of the first matched step and the last take word of the last matched step. |
| A token repeats (for example `ๆ` or a repeated word) | Each occurrence has its own step in order; the index picks one occurrence. |
| A start token is unmatched | Try the next matched token inside the same beat; if none, unresolved `token-missing`. |
| An end token is unmatched | Try the previous matched token inside the same beat; if none, unresolved `end-token-missing`. |
| Start and end beat are the same, and both indexes are present with start > end | Invalid document at save (`invalid-anchor`). |

When an end index is absent, the resolver computes the last index. If the resolved start is greater than the resolved end inside one beat, it refuses `invalid-anchor`; it does not clamp.
| A start word is removed by an ordinary cut and the end word is kept | Use the end word, exactly as `computeSceneSlices` falls back today. |
| A start or end word is inside a removed range replaced by a punch-in whose generated item remains | Unresolved `replaced-words` until the creator re-anchors or undoes the punch-in. Do not fall back across the replacement. |
| Both anchor words are removed | Unresolved `words-removed`. |
| The beat was skipped in the take (no attempt) | Unresolved `beat-skipped`. |
| The current state keeps material from more than one usable attempt (for example after a manual restore) | Unresolved `ambiguous-attempt`. |
| A Swap chooses another attempt and the state keeps only that attempt | Resolve against the attempt that plays in the current state. |
| The script revision changed | Unresolved `stale-script`. Never remap by beat position. |
| A locked scene with a stale or missing anchor | It stays locked and unresolved. Export refuses; the UI says "This scene's script changed. Re-anchor or unlock it." |
| Start beat comes after end beat | Invalid document at save (`invalid-anchor`). |

Unresolved is visible, never silent. The storyboard list marks the scene. Preview and export refuse with 422 `unresolved-anchor` and list the scene IDs. A move or a cut never changes an anchor. A move changes only the order of items in the sequence; the anchor still resolves to its words.

**Word anchors.** A schema 1 scene has no source scope. `parseStoryboard` keeps `sourceId: ""` and `transcriptVersion: 0`. Resolution binds it **in memory only** to the context's recording source and transcript version, but only when both word IDs exist there. Otherwise it is unresolved with `unbound-words`. A bound word anchor is valid only for its source and transcript version; a different version is unresolved with `stale-words`. A preview always gives `recording-words`. The preview panel says "This scene uses recording words. Anchor it to the script to preview it." The app never invents a mapping. A read does not re-bind or rewrite the document. An explicit save may send an empty scope; the API fills it from the active recording when both IDs exist, otherwise it stays empty. Only that save changes the canonical version and the version guard.

**Reads and versions.** `GET /api/storyboard` returns the canonical serialized version of the stored document. In-memory binding and token defaults never change that version. `expectedVersion` on save compares the same canonical version. A migration from schema 1 to schema 2 is a deterministic parse; it writes nothing until the creator saves.

**Cues.** A prop may name a cue in one of two ways: `cueWordId` (today) or `{ cueBeatId, cueTokenIndex?, cueScriptRevision }`. The beat cue is scoped to `cueScriptRevision`; a missing or different revision is unresolved `stale-cue`. The pair resolves through the same token mapping. `resolvePropCues(props, wordPositions, items)` now takes the output of `wordPositions` instead of raw source words, so generated words and removed words follow the same rule. A cue that does not resolve is dropped from the render and reported in the preview plan; it never falls back to an even schedule. A generated word has no take-token identity, so a beat cue never resolves to one.

**Migration.** `parseStoryboard` accepts schema 1 and 2. A schema 1 scene gets `anchor: { kind: "words", sourceId: "", transcriptVersion: 0, ... }`. Existing recording storyboards keep working when their word IDs exist in the active recording transcript: the resolver binds them in memory for preview and export. The creator needs no manual bind. A save writes schema 2 and keeps lock and disabled flags. A schema 2 document with a newer revision refuses as today.

### D8. One media snapshot for preview, export, resolve, look and comments

Every media reader takes one context:

```ts
export type MediaContext = {
  kind: "recording" | "preview";
  sourceId: string;
  sequenceId: string;
  revision: number;
  transcriptVersion: number;
  scriptRevision: string;
  /** Required for preview and export; a read may omit it. */
  storyboardVersion?: string;
};
```

- `/api/storyboard/preview`, `/api/storyboard/export`, `/api/resolve`, `/api/look` and `/api/comments` accept an optional `context`. **Absent `context` keeps today's behavior: the active recording source, its active sequence and its latest transcript.** Old clients therefore keep working during migration. `kind: "preview"` requires the pointer and its source; `kind: "recording"` requires the active recording source and a sequence that belongs to it, and a mismatch answers 409 `stale-context`. The export still requires the explicit `sequenceId` and `revision` as today.
- A storyboard read for a context returns `{document, version}`. A preview plan or export carries that `version`. If the document changed before the job starts, the server answers 409 `stale-version` with the current document, exactly as `save` does. `expectedVersion` remains the only write precondition. `resolve`, `look` and `comments` may omit `storyboardVersion`; they fill it from the current document. `preview` and `export` must send the version they showed.
- All five readers call the same `computeSceneSlices` with the export `fps`, the same source video duration and source frame rate, and the same `frameRoundTimeline` boundaries. The preview uses the same frame-rounded timeline as the export; there is no microsecond alternative. `resolvePropCues` runs on the slice items of that timeline. A test asserts that the joined scene slices equal the compiled timeline after the one rounding step.
- **Preview output timeline.** A preview plan is `[PREVIEW card 2.0 s] + brand plan (title and outro) + frame-rounded scene steps`. The 2.0 s card is first and is counted in output time. A preview player, resolver, look or pin uses those output frames. A time inside a scene maps to the card frames, plus the frames of every brand step before that scene, plus the scene frame. The recording preview keeps today's behavior and has no PREVIEW card.
- **Layout in a preview.** `talk` scenes show the placeholder card "Camera: <beat text>". A `speaker-inset` or `side-by-side` scene shows its visual full-frame, because there is no camera picture. The plan marks `previewLayout: "full-frame"`.
- **Brand cards.** Title, outro and brand steps keep their normal position and duration. The preview export and player add one "PREVIEW — synthetic voice" card as the **first** step, 2.0 s at the export frame rate, before the title. The card is outside the sequence timeline but inside output time. Provenance records the card and the preview context.
- **Disabled scenes.** A disabled scene keeps its speech and slice and renders as talk (`effectiveVisual`). In a preview it shows the camera placeholder. It never restores its saved slide as an automatic cover.
- **Locked scenes.** A locked scene keeps its position and visual. A locked scene with an obsolete beat anchor stays unresolved (D7).
- **Comments.** Comments bind to output time. In a preview context the comments route refuses with 422 `preview-read-only`, because a preview timeline is transient. Comments stay available for recordings.

### D9. The punch-in operation and the generated item

One new sequence item and one new edit operation. Both live in `packages/sequence`.

```ts
export type Generated = {
  kind: "generated";
  id: ItemId;
  /** The matched audio asset; sha256 of the stored WAV bytes. */
  assetId: string;
  /** Immutable duration of the asset, whole microseconds. */
  assetDurationSeconds: number;
  /** Playable part of the asset, `0 <= inSeconds < outSeconds <= assetDurationSeconds`. */
  inSeconds: number;
  outSeconds: number;
  /** The operation that inserted it. Word ids derive from it. */
  punchInId: string;
  /** The words the asset speaks, in asset-local seconds. Immutable. */
  words: SourceWord[];
  text: string;
  cover: "auto" | "keep-picture";
  /** The first target's source start, for the keep-picture cover. */
  coverSourceSeconds: number;
};

/** A removed range. A punch-in marker names the generated replacement. */
export type Removed = {
  kind: "removed";
  id: ItemId;
  inSeconds: number;
  outSeconds: number;
  punchInId?: string;
};

export type SequenceItem = Clip | Removed | Gap | Generated;

export type PunchInOperation = {
  kind: "punchIn";
  /** Sorted, non-overlapping source ranges in one passage; removed ranges may sit between them. */
  targets: Target[];
  assetId: string;       // the matched asset from Hear
  heardId: string;       // the Hear result that produced it
  transcriptVersion: number;
  heardSettingsHash: string;
  text: string;
  cover: "auto" | "keep-picture";
  card?: CardIdentity;
};

/** What the log stores: the client operation plus the server-owned asset facts. */
export type StoredPunchInOperation = PunchInOperation & {
  assetDurationSeconds: number;
  words: SourceWord[];
  /** The first target's source start, for the keep-picture cover. */
  coverSourceSeconds: number;
  /** The provider cache asset behind the matched asset, for audit and retention. */
  providerAssetId: string;
};

/** The resolved picture of one generated piece. */
export type CompiledCover =
  | { kind: "source-video"; sourceSeconds: number; mute: true; freezeLastFrame: true }
  | { kind: "slide"; template: string; props: Record<string, unknown> }
  | { kind: "asset"; assetId: string; assetKind: "image" | "video" }
  | { kind: "text-card"; text: string };

export type CompiledGenerated = {
  kind: "generated";
  itemId: ItemId;
  assetId: string;
  inSeconds: number;
  durationSeconds: number;
  /** Asset-local start of this piece; split pieces add their slice offset. */
  visualOffsetSeconds: number;
  cover: CompiledCover;
};
```

**The operation.** `punchIn` is one saved-state operation. It validates the targets against one input state, then:

1. Splits every clip at the target edges.
2. Turns each target range into a `removed` marker with `punchInId = opId`. The removed markers cover the targets exactly.
3. Inserts one `generated` item immediately before the first removed marker.
4. Normalizes neighbouring clips once (existing rule) and gives fresh items `<opId>:<n>` IDs. The generated item is one of those items, so its ID is deterministic.

Target rules, checked before any change:

- at least one target, sorted by the state order, each `inSeconds < outSeconds`, no overlap, no zero-length target;
- every target lies inside a `clip`; a target that names a `generated`, `gap` or `removed` item refuses `invalid-target`;
- the targets form one passage: every item between two targets is a `removed` range, and every source second between two targets is inside one of the targets or a `removed` range. A `clip`, `gap` or `generated` item between targets refuses "A punch-in replaces one passage." This includes two disjoint targets inside one clip.
- the summed target length is at most 30 s;
- at least one transcript word midpoint lies in a target;
- the state is at revision `expectedRevision`; otherwise 409 `stale-revision`.

**Server-owned values.** The client sends `targets`, `assetId`, `heardId`, `transcriptVersion`, `heardSettingsHash`, `text`, `cover` and `card`. The server compares the transcript version with the current transcript and compares the settings hash with the Hear record inside the decision transaction. A mismatch refuses with `heard-mismatch`. The server reads `assetDurationSeconds`, `words`, `coverSourceSeconds` and `providerAssetId` from the Hear record. It assigns each word the id `<opId>:w<n>`. It fills `StoredPunchInOperation` before `apply` and before the log write. The log therefore carries the full values, and `history.fold` replays the operation without a store read. A client-sent duration, word list or cover source is ignored.

**Generated words.** Generated words keep asset-local times for the life of the item, including after a cut. `validateState` checks every word against `[0, assetDurationSeconds]`, never against the shorter `[inSeconds, outSeconds]`. Projection includes a word only when its midpoint is inside `[inSeconds, outSeconds)`. A word exactly on a split boundary belongs to the later part. A projected key is `<punchInId>:w<n>@<itemId>`, so two parts of one asset never duplicate a key.

**Restore and replacement.** One pure `restoreEligibility(state, targets)` runs for both `restore` and `swap.restore`. It refuses any removed target that carries a `punchInId` while a generated item with that `punchInId` remains in the state. The sentence is "This range is replaced by a generated clip. Undo the punch-in to restore it." When the last part of the generated item is cut, no replacement remains; the operation may then turn the marker back into source clips and clears `punchInId`. A punch-in whose generated item is gone never blocks a later restore or swap.

**Source coverage invariant.** Clips and removed ranges still cover `[0, sourceDurationSeconds]` exactly once. A generated item adds material and never covers a source second. `validateState` enforces both statements. No operation copies source seconds.

**History and transaction.** The operation, its new revision, its log entry and the Keep-row deletion for `card` commit in one transaction under the project lock. The op ID is the client UUID, so a repeat request is idempotent. Undo and Redo restore whole saved states as today. The Undo label is `punch in "<words>"`.

### D10. Generated items in every path

`Generated` changes every consumer of `SequenceItem`. Each one gets an explicit rule.

| Path | Rule |
|---|---|
| `project()` | A generated item appends its words at its position. `ProjectedWord` gains `origin: "source" \| "generated"`; a generated key is `<punchInId>:w<n>@<itemId>`. Only a word whose midpoint is inside `[inSeconds, outSeconds)` appears. Asset-local times are kept; the position function offsets them by the item. |
| `compileSequence()` | `compileSequence(state, { coverFor? })` emits `{ kind: "generated", itemId, assetId, inSeconds, durationSeconds, visualOffsetSeconds, cover }`. It calls `coverFor(item)` for a generated item; the server supplies the D12 resolver, so `packages/sequence` has no storyboard dependency. Without `coverFor`, the cover is the item's text card. `CompiledItem` gains that member. `TimelineItem` repeats the same structural cover union locally, so `packages/media` gains no new package dependency. |
| Plain export (`packages/media` + `/api/export`) | Resolves the asset path, plays the matched audio, and renders the same D12 cover through the same generated-step renderer as the storyboard export. It starts the cover at `visualOffsetSeconds` and uses the item's own duration; no source trim. |
| Storyboard export | A scene slice splits at generated edges. A source run keeps the scene visual; a generated run becomes its own step with the matched audio and the same D12 cover. The split piece keeps the original cover and adds the slice offset to `visualOffsetSeconds`. It never plays source audio over a generated run. |
| Playback | The client schedules the matched asset from `GET /api/media/speech/<assetId>` at the compiled position and shows the same D12 cover with the same `visualOffsetSeconds`. The schedule rebuilds on a revision change. A missing asset stops playback with one sentence. |
| `computeSceneSlices` / `wordPositions` | Treats generated like a clip for offsets and words. A scene boundary splits it for timing only; its cover stays whole (D12). |
| `cut` | A generated range is removed without a source marker: the item splits into up to two generated items with adjusted `in`/`out`. Each piece has `visualOffsetSeconds = inSeconds`, so the picture and the audio stay coherent. A whole generated item is deleted; its `punchInId` markers stay removed until Restore. |
| `restore` / `swap.restore` | Both use `restoreEligibility`. They refuse a generated target and a replaced marker while any generated item with that `punchInId` remains. They become allowed after the last part is cut. Restoration never duplicates speech. |
| `move` | A generated item moves only as a whole (`{itemId}`), with its `coverSourceSeconds`. A ranged target refuses "Move a generated clip as a whole." A point `{itemId, atSeconds}` is refused inside a generated item. |
| `swap` | Refuses any generated target: "A Swap changes recorded attempts only." Its `restore` list uses `restoreEligibility`. |
| `insertGap` | A point before or after a generated item is valid. |
| `setParagraphBreak` | A paragraph break at a source time inside a `removed` marker with `punchInId` refuses `invalid-operation`: "A paragraph break cannot split a generated replacement." Generated words are never paragraph starts; the break before the item stays before it. |
| Selection | Generated words may be selected for Hear or Cut. A punch-in over generated material refuses: "Punch in recorded speech only. Undo the earlier punch-in instead." |
| Search | Transcript search includes generated words, marked "generated". |
| Retranscription | A new transcript version never changes a generated item or its words. |
| Freeze (Cleanup) | Stores the compiled timeline with generated items included. A freeze made before this track still parses. Cleanup reads source words only, so a generated word never becomes a filler cut. |
| Prune | A generated asset is kept while any sequence revision, log entry or preview pointer names it. |
| Missing asset | Export and playback refuse before the job: "The generated clip in <item> is missing. Undo the punch-in." No silent fallback. |

`validateState` refuses a generated item with `inSeconds < 0`, `outSeconds > assetDurationSeconds`, `outSeconds <= inSeconds`, an empty `assetId`, or a word outside `[0, assetDurationSeconds]`.

**Duration change.** A punch-in changes the sequence length by the generated duration minus the replaced span. Every later item, cue and scene position comes from the new compiled timeline. The app never keeps a fixed frame offset.

### D11. Size limits and the post-synthesis duration

- **Before payment.** The text to speak must be non-empty after trimming. `countWords(text, language)` (Script-First `tokenize`) must be at most 25. `splitBeats(text, language)` must return at most one beat, so the text is one sentence or one line. A newline or a sentence terminator followed by whitespace makes a second beat. Thai uses the same segmenter, so Thai word counts match Script-First. Tags and punctuation count as text, not words.
- **Selection.** The replaced source span is at most 30 s (D9) and holds at least one word.
- **After synthesis.** The output duration is unknown before generation. If `durationSeconds > 10`, the app keeps the paid result in the cache, refuses Hear and Insert, and shows: "This clip is 12.3 s. Shorten the text to 10 s or less." The actions are "Edit text" and "Keep cached take". The app never trims speech automatically and never charges again for the same text.
- **Why two limits.** The word limit protects the price before the call. The duration limit protects the edit after the call. The 25-word and 10-second limits are both required. A 25-word Thai sentence that runs 12 s is refused after synthesis with the sentence above.

### D12. The automatic cover

The cover is one generated item's picture. It is a pure function with tests.

`chooseCover({ cover, scene, hasSceneAsset, punchedText })` returns one of:

1. `cover: "keep-picture"` → `{ kind: "source-video", sourceSeconds, mute: true, freezeLastFrame: true }`. The base `sourceSeconds` is the persisted `coverSourceSeconds`; a compiled piece adds `visualOffsetSeconds`. The result is clamped to the source. This is always a muted source-video step. When the generated clip is longer than the source video after that point, the last frame repeats. When it is shorter, the step ends with the clip. It is never an audio-bearing still and never plays source audio.
2. else the scene's effective visual is `slide` → `{ kind: "slide", template, props }`. Props resolve with `resolvePropCues`; a cue after the cover start is clamped to 0.
3. else the scene's effective visual is `generated-image` or `generated-video` with an existing asset → `{ kind: "asset", assetId }`. A video asset loops.
4. else → `{ kind: "text-card", text: punchedText }` in the brand style.

- `scene` carries the effective visual, the template, the props and the asset ID of the scene at the **generated item's start**. A disabled scene is `talk`, so its saved slide never comes back. It falls to rule 4. With no storyboard, `scene` is absent and rule 4 applies.
- A scene boundary inside a generated item does not change its cover. Timing may split the step; the picture stays the item's cover.
- A missing scene asset falls to rule 4 and adds a provenance warning. The export still succeeds.
- `keep-picture` needs only the first target, which always exists. It never needs a scene.
- Plain export, storyboard export and playback call the same `chooseCover` and the same generated-step renderer. There is no second cover policy.
- The cover rule runs on the server, not in a component.

### D13. Sound match, rendered once before Insert

Hear and Insert use one matched asset. The export plays that asset unchanged.

- **Loudness.** Measure the source's kept audio in the 10 s before the first target and the 10 s after the last target (clamped to the source, excluding every target). Let `L_surround` be the mean of the two integrated LUFS values. A missing, NaN or negative-infinity measurement is unavailable; use the other side. When both sides are unavailable, use the whole source. When that also fails, set `L_surround = L_clip`. The speech gain is `G_speech_dB = clamp(L_surround - L_clip, -12, +12)`, where `L_clip` is the clip's integrated LUFS. A non-finite `L_clip` sets `G_speech_dB = 0`. All arithmetic is in dB. If the true peak would exceed -1 dBTP, reduce `G_speech_dB` in 1 dB steps until it does not. Never pass a non-finite gain to FFmpeg. Never raise the clip above the surround level.
- **Room tone.** Search backward from the first target up to 5 s. Then search forward from the last target up to 5 s. A candidate is a 0.5 s window with no transcript word and RMS below -45 dBFS. Take the quietest window. Its RMS is `R_sample` dBFS; the source room-tone target is `R_source = R_sample` (the chosen window is the reference). The bed gain is `G_room_dB = R_source - R_sample = 0 dB`: the bed plays at the source's own room-tone level. Mix it under the speech. After the mix, if the true peak exceeds -1 dBTP, lower `G_room_dB` first, then `G_speech_dB`. If no window exists, use digital silence and record `roomTone: "none"`. Never take room tone from a target range and never boost the bed above the source level.
- **Edges.** Apply a 20 ms linear fade-in and a 20 ms linear fade-out inside the clip's own duration. Do not overlap the neighbours and do not crossfade, so the compiled duration never changes. A clip shorter than 80 ms uses half-duration fades, at most 20 ms each. A clip shorter than 40 ms skips the fade. The app does not claim a join is clickless: a neighbour can start abruptly. It guarantees these measurable limits: no sample overlap, no duplicated source sample, the first and last samples are 0 when a fade applies, the fade is monotonic, and every sample stays within [-1, 1].
- **Output.** 48 kHz stereo WAV, the export's audio format. The matched file is written to `assets/speech/<sha256>.wav`. Hear inserts the matched `speech_assets` row with `kind: "matched"` and one `hear_records` row in a cache transaction. That hash is the generated item's `assetId`. The provider asset stays cached.
- **Determinism.** The match depends on the state at `expectedRevision`. Insert refuses when the revision, targets or heard clip changed. Hear writes no provider cache row and no sequence, source, storyboard or preview pointer state. Confirm owns the provider rows. The `hear_records` row binds `project_id`, `source_id`, `sequence_id`, `transcript_version`, `revision`, `targets_json`, optional `card_json`, `text_hash`, `settings_hash`, `asset_id`, `provider_asset_id`, `duration_seconds`, `words_json`, `cover_source_seconds` and `expires_at`.
- **Hear record.** It expires after 30 minutes or when the sequence revision changes. Insert requires the row and an exact match of project, source, sequence, transcript version, revision, targets, card, text hash, settings hash and asset.

### D14. "Fix with my voice" on a review card

The card path must name a short, unique source span. It never replaces a whole beat.

- Offer the action only for an open card with a `number` or `name` reason, a drafted take, the active source and the current script revision. A coexisting `no-good-attempt` does not suppress the action. A card with only `no-good-attempt`, `two-good-attempts` or `skipped` offers no action.
- **Ambiguous attempt.** If the current state keeps material from more than one usable attempt of the beat, for example after a manual restore, disable the action with "This beat plays more than one attempt. Keep one attempt before you fix a word." Resolve nothing by guessing.
- **One passage rule.** Collect every candidate error span in the beat: each unmatched number expression and each name substitution. If there is exactly one span, and it is unique and at most 25 words and 10 s of source, offer the action for that span. If there are two or more separate spans, disable the action with "This beat has more than one separate error. Fix them manually or re-record the beat." The action never replaces a whole beat and never acts twice on one card.
- **`number`.** An unmatched script number expression gets the take span of its alignment step, from the first word to the last, expanded to whole words. If two candidate steps match the same script expression, the earlier step in token order wins. If the alignment gives a gap, the action is disabled with "The wrong number has no spoken passage. Cut or re-record the beat."
- **`name`.** A name that the take says differently gets the take span of its unique mismatch step, so the creator can substitute the correct name. A missing name has a gap, not a span; a repeated or ambiguous match has no unique span. Both disable the action with "The name is missing or ambiguous, so there is no unique passage to replace."
- **Other reasons.** `no-good-attempt`, `two-good-attempts` and `skipped` never offer the action on their own. When `number` or `name` also applies, the number/name rule decides.
- **Text.** The panel starts with the script text of the target span for a number or a name substitution. The creator may edit it. The edit must pass D11.
- **Binding.** The panel sends `card: { takeId, scriptRevision, beatId }`, `sequenceId`, `expectedRevision`, `transcriptVersion` and the `heardId`. Inside one transaction the server re-derives the single span from stored data. It refuses 409 `card-changed` when the script revision, transcript version, sequence revision, card openness, span list or span count differ. The action is valid only for the card's current attempt.
- **Card lifecycle.** A punch-in carrying a card is an effective card operation, like Swap and Cut. It deletes the card's Keep row in the same transaction. It closes the card, so the action does not appear again on that card. An effective Swap or Cut also closes the card; while it is closed the Fix action is absent. Undo reopens the card and the action returns; Redo closes it again. A later manual edit that changes the beat's kept ranges makes a Keep fingerprint stale by the existing rule.
- **No target.** The action is absent, not broken. The card still offers Keep, Swap and Cut.

## Contracts: HTTP and jobs

All routes are thin adapters over server functions in `apps/web/server/`. Bodies are JSON. Errors use the existing `{ code, error }` shape.

| Route | Body | Success | Refusals |
|---|---|---|---|
| `POST /api/speech/quote` | `{ root, purpose: "punch-in" \| "preview", text?, beats?: [{ beatId, text, settings? }], scriptRevision?, sequenceId?, expectedRevision?, transcriptVersion?, targets?, card?, language, settings? }` | 200 `{ quoteId \| null, parts: [{ ordinal, requestKey, characters, priceCents, cached, assetId?, durationSeconds? }], characters, priceCents, priceUsd, currency, pricingRevision, voiceConsentAt, expiresAt, cached, breakdown }` | 409 `live-disabled`, 409 `pricing-missing`, 409 `voice-consent-missing`, 409 `language-not-approved`, 409 `text-not-approved`, 409 `stale-preview-script`, 409 `request-in-progress`, 422 `voice-missing`, 422 `language-required`, 422 `limit-words`, 422 `limit-sentences`, 422 `empty-text`, 422 `context-mismatch` |
| `POST /api/speech/confirm` | `{ root, quoteId, confirmationId }` | 202 `{ jobId, requestKeys, confirmedPriceCents }` or 200 `{ ready: true, parts }` when all parts became ready | 409 `quote-used`, 409 `quote-expired`, 409 `quote-stale`, 409 `request-in-progress`, 422 `quote-mismatch` |
| `POST /api/speech/hear` | `{ root, targets, expectedRevision, sequenceId, transcriptVersion, card?, language, text, settings? }` | 202 `{ jobId, heardId, heardSettingsHash }` | D9 target rules, 409 `stale-revision`, 409 `stale-transcript`, 409 `speech-not-ready`, 422 limit codes |
| `POST /api/sequence/ops` | `{ root, opId, sequenceId, expectedRevision, op }` with `op.kind: "punchIn"` | 200 `SequenceView` | 409 `stale-revision`, 422 `invalid-operation`, 409 `heard-not-ready`, 409 `heard-expired`, 409 `heard-mismatch`, 422 `limit-duration` |
| `POST /api/preview/build` | `{ root, scriptRevision, language, settings, beats, quoteId? }` | 202 `{ jobId }` | 409 `stale-preview-script`, 409 `speech-not-ready`, 422 limit codes |
| `POST /api/storyboard/preview` | `{ root, context? }`; an absent context reads the active recording | 200 preview plan | 404 `no-preview` for a preview context, 422 `unresolved-anchor`, 409 `stale-version`, 409 `stale-context` |
| `POST /api/storyboard/export` | existing body plus optional `context` | 202 job | 422 `unresolved-anchor`, 409 `stale-version`, 409 `stale-context`, 409 `source-changed` |
| `GET /api/media/speech/:assetId` | none | 200 WAV | 404 `unknown-asset` |

- **Confirm is the only paid entry.** `POST /api/speech/confirm` is the only route that starts a provider call. It starts exactly one paid generation job for its exact batch. `hear` and `preview/build` are local jobs over ready parts: Hear renders the matched clip, build joins the preview. Neither ever synthesizes. A cache hit starts no paid work.
- **Ready-only paths.** `hear` and `preview/build` compute every distinct request key and require each part to be `ready` with valid bytes. If any part is missing, `reserved`, `running`, `failed` or corrupt, they refuse 409 `speech-not-ready` and name the parts. They never fall back to a quote or a provider call. `preview/build` with a `quoteId` uses that quote's ordered parts; without one, it requires every computed key to be ready (the all-cached path).
- **Job kind.** The job registry adds `"speech"` and `"preview"`. `jobs-api.ts` lists both. Progress and cancellation use the existing registry.
- **Status.** `GET /api/jobs/:id` returns `{ status, progress, result?, error? }`. A speech job's result is `{ requestKeys, assets: [{ requestKey, assetId, durationSeconds, words }], charged }`. A preview job's result is `{ sourceId, sequenceId, transcriptVersion }`.
- **Hear record.** Hear writes one `hear_records` row. It binds `heard_id`, `project_id`, `source_id`, `sequence_id`, `transcript_version`, `revision`, `targets_json`, optional `card_json`, `text_hash`, `settings_hash`, `asset_id`, `provider_asset_id`, `duration_seconds`, `words_json`, `cover_source_seconds`, `created_at` and `expires_at`.
- **Hear state.** Hear never writes a source, a sequence, a storyboard or a preview pointer. It writes the matched `speech_assets` row and the `hear_records` row. It does not write provider cache rows; confirm owns those. A punch-in insertion is the only sequence write.
- **Hear readiness.** Before target resolution or job creation, Hear checks the requested transcript version against the current version. A mismatch answers 409 `stale-transcript`. Insert sends `op.transcriptVersion` and `op.heardSettingsHash` from the prepared Hear context. Insert accepts only a finished Hear row for the same project, source, sequence, transcript version and revision, with the same targets, card, text hash and settings hash, and a valid asset. Any difference refuses `heard-mismatch`; a missing or expired row refuses `heard-expired`; a running or failed Hear refuses `heard-not-ready`.
- **Stale results.** A job result carries its request key and revision. Publication rechecks both. A stale result is discarded with 409 and never applied.
- **Missing key or asset.** A missing key fails at quote. A missing asset fails at Hear, Insert, playback and export with one sentence. A missing asset at export names the item and offers Undo.
- **Restart.** The first project access recovers interrupted speech jobs as in D5. Recovery never fails a job that the current registry marks active. A preview job does not resume automatically. "Resume preview" reuses every ready beat and obtains a new quote and confirmation for missing parts.
- **Idempotency.** `confirmationId` is a client UUID and unique. `opId` is a client UUID and unique. A repeat returns the first result.
- **Live gate.** The confirm route checks `SPEECH_LIVE=1`, an owner-approved pricing row, the project's own-voice consent, a `speech_live_languages` row for the language and, for Thai, the exact text hash in `speech_live_texts`. A cache hit bypasses all of them. A pricing row is a rate, not blanket spend consent; each quote and confirmation is specific to one exact batch.

## Data: `project.db` schema version 5

One migration from version 4, in place, in one transaction, version last. Versions 2 and 3 migrate through 4 to 5. Another version is refused as today. The migration never deletes media.

```sql
ALTER TABLE project ADD COLUMN voice_id TEXT;         -- NULL until the creator sets an own voice
ALTER TABLE project ADD COLUMN voice_consent_at TEXT; -- NULL until the creator accepts the own-voice sentence

ALTER TABLE sources ADD COLUMN origin TEXT NOT NULL DEFAULT 'recording'
  CHECK (origin IN ('recording', 'preview'));
ALTER TABLE sources ADD COLUMN media_hash TEXT;       -- plain sha256 for a preview; NULL otherwise
-- content_hash stays UNIQUE. A preview stores 'preview:' + previewIdentity, so
-- it never collides with a recording or with different preview inputs.

CREATE TABLE editor_scripts (
  project_id TEXT PRIMARY KEY,
  script_text TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,          -- JSON.stringify(splitBeats(text).map(beat => ({beatId: beat.id, text: beat.text})))
  script_revision TEXT NOT NULL,        -- sha256(snapshot_json)
  speech_settings_json TEXT NOT NULL,
  settings_hash TEXT NOT NULL,          -- sha256(canonical settings JSON)
  updated_at TEXT NOT NULL
);

CREATE TABLE speech_pricing (
  model TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  currency TEXT NOT NULL CHECK (currency = 'USD'),
  usd_per_character REAL NOT NULL CHECK (usd_per_character > 0),
  first_use_fee_usd REAL NOT NULL CHECK (first_use_fee_usd >= 0),
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE speech_live_languages (
  language TEXT PRIMARY KEY CHECK (language IN ('th', 'en')),
  model TEXT NOT NULL,
  probe_id TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE speech_live_texts (
  text_hash TEXT PRIMARY KEY,
  language TEXT NOT NULL CHECK (language = 'th'),
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL
);

CREATE TABLE speech_quotes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('punch-in', 'preview')),
  kind TEXT NOT NULL CHECK (kind IN ('single', 'batch')),
  voice_id TEXT NOT NULL,
  model TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('th', 'en')),
  context_json TEXT NOT NULL,
  context_hash TEXT NOT NULL,
  script_revision TEXT,
  settings_hash TEXT,
  characters INTEGER NOT NULL CHECK (characters > 0),
  part_count INTEGER NOT NULL CHECK (part_count >= 1),
  beat_count INTEGER NOT NULL CHECK (beat_count >= 0),
  ordered_keys_hash TEXT NOT NULL,
  quote_hash TEXT NOT NULL,
  pricing_revision INTEGER NOT NULL,
  voice_consent_at TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  confirmed_price_cents INTEGER CHECK (confirmed_price_cents >= 0),
  currency TEXT NOT NULL CHECK (currency = 'USD'),
  breakdown_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  confirmation_id TEXT UNIQUE,
  job_id TEXT
);

CREATE TABLE speech_quote_parts (
  quote_id TEXT NOT NULL REFERENCES speech_quotes(id),
  request_key TEXT NOT NULL,
  first_ordinal INTEGER NOT NULL CHECK (first_ordinal >= 0),
  text TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  characters INTEGER NOT NULL CHECK (characters > 0),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  confirmed_price_cents INTEGER CHECK (confirmed_price_cents >= 0),
  cached INTEGER NOT NULL CHECK (cached IN (0, 1)),
  asset_id TEXT,
  duration_seconds REAL,
  failure_revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (quote_id, request_key)
);

CREATE TABLE speech_quote_beats (
  quote_id TEXT NOT NULL REFERENCES speech_quotes(id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  beat_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  PRIMARY KEY (quote_id, ordinal)
);

CREATE TABLE speech_requests (
  request_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('minimax', 'fake')),
  project_id TEXT NOT NULL,
  voice_id TEXT NOT NULL,
  model TEXT NOT NULL,
  language TEXT NOT NULL CHECK (language IN ('th', 'en')),
  text TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  characters INTEGER NOT NULL CHECK (characters > 0),
  pricing_revision INTEGER,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'running', 'ready', 'failed')),
  charge_state TEXT NOT NULL CHECK (charge_state IN ('none', 'unknown', 'charged')),
  asset_id TEXT,
  duration_seconds REAL,
  words_json TEXT,
  usage_characters INTEGER,
  voice_fee_incurred INTEGER NOT NULL DEFAULT 0 CHECK (voice_fee_incurred IN (0, 1)),
  trace_id TEXT,
  cost_usd REAL,
  error_code TEXT,
  error_message TEXT,
  job_id TEXT,
  sent_at TEXT,
  failure_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE speech_assets (
  asset_id TEXT PRIMARY KEY,            -- sha256 of the file bytes
  provider TEXT NOT NULL CHECK (provider IN ('minimax', 'fake')),
  kind TEXT NOT NULL CHECK (kind IN ('provider', 'matched')),
  path TEXT NOT NULL UNIQUE,            -- assets/speech/<asset_id>.<ext>
  media_type TEXT NOT NULL,
  duration_seconds REAL NOT NULL CHECK (duration_seconds > 0),
  sample_rate INTEGER NOT NULL CHECK (sample_rate > 0),
  channels INTEGER NOT NULL CHECK (channels IN (1, 2)),
  created_at TEXT NOT NULL
);

CREATE TABLE hear_records (
  heard_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  sequence_id TEXT NOT NULL,
  transcript_version INTEGER NOT NULL CHECK (transcript_version >= 1),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  targets_json TEXT NOT NULL,
  card_json TEXT,
  text_hash TEXT NOT NULL,
  settings_hash TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  provider_asset_id TEXT NOT NULL,
  duration_seconds REAL NOT NULL CHECK (duration_seconds > 0),
  words_json TEXT NOT NULL,
  cover_source_seconds REAL NOT NULL CHECK (cover_source_seconds >= 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE preview_sources (
  project_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  sequence_id TEXT NOT NULL REFERENCES sequences(id),
  transcript_version INTEGER NOT NULL CHECK (transcript_version >= 1),
  script_revision TEXT NOT NULL,
  settings_hash TEXT NOT NULL,
  ordered_keys_hash TEXT NOT NULL,
  beat_keys_hash TEXT NOT NULL,
  bytes_hash TEXT NOT NULL,
  timing_hash TEXT NOT NULL,
  preview_identity TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX speech_requests_status ON speech_requests(status);
```

- `SourceRow` gains `origin: "recording" | "preview"` and `mediaHash: string | null`. `NewSource` keeps both **optional** with defaults `"recording"` and `null`, so existing callers and tests do not change.
- `addSource` stores the origin and refuses `activate: true` for a preview. `sourceByHash` keeps its meaning. Preview registration uses a separate `addPreviewSource` call that writes `content_hash = "preview:" + previewIdentity` and `media_hash = sha256(bytes)`.
- `mapSourceRow` reads both columns. A version 4 row migrates with `origin = 'recording'` and `media_hash = NULL`.
- A quote is a header plus distinct `speech_quote_parts` and an ordered `speech_quote_beats` list. The parts hold the exact text and settings, so the batch is reconstructible without the browser. Repeat beats share a part. A single punch-in is a batch of one.
- `editor_scripts.snapshot_json` is the same serialization a take stores. `take-api` and `ProjectDb.recordTakeUpload` already hash that JSON; the shared `scriptSnapshot` keeps them identical.
- `speech_live_languages` records the one-time probe per language. `speech_live_texts` records the exact approved Thai text hash. No smoke bypass exists.
- `hear_records` binds every field Insert checks. `speech_assets.provider` keeps fake and real audio apart. A live cache lookup filters `provider = 'minimax'`.
- `prune` keeps every asset named by a `speech_requests` row and by every effective sequence revision. Automatic orphan deletion does not run.

## Stories

### Story V1: A speech provider with quote, cost and cache

**As a** creator
**I want** speech generation to show its estimated cost and never charge twice for the same text
**So that** I use my voice clone without surprises

**Acceptance Criteria:**
- Given an uncached live request, When the creator asks for it, Then the app shows characters, the estimated USD quote, the pricing revision, the model, the voice and the expiry. It runs only after one confirmation of that quote. The quote is a bound under owner pricing, not a guarantee of the provider's usage.
- Given a preview with three missing beats, one cached beat and one repeated beat, When the creator asks for a quote, Then one batch quote holds five ordered beats and four distinct parts. It prices the three missing parts, includes the first-use fee per distinct missing part, and excludes the cached part. The confirmation owns that exact batch.
- Given a request whose live flag, pricing revision, voice consent, language approval, Thai text approval or exact context changed after the quote, When the creator confirms, Then the app refuses `quote-stale` or the specific approval code and asks for a new quote.
- Given every distinct part is cached, When the creator asks for the preview or punch-in, Then the app returns the cached parts with no quote and no confirmation.
- Given a quote reserves a request key, When a second quote asks for the same key, Then it shares the reserved row and never authorizes a second call.
- Given a part becomes ready after the quote, When the creator confirms, Then the confirmed amount drops by that part and is never more than the quote.
- Given a part that was cached at quote time is now missing or corrupt, When the creator confirms, Then the app refuses `quote-stale`; a lost cached part needs a fresh quote.
- Given the same text, voice, model, language and settings, When it is requested again, Then a ready request with matching bytes returns without a call, a quote or a confirmation.
- Given the same request after an edit to one setting, When the quote is made, Then the request key differs and the app shows a new quote.
- Given an expired quote or a second confirmation of a used quote, When the creator confirms, Then the app refuses with `quote-expired` or `quote-used` and shows the next step.
- Given two confirmations of one request key at the same time, When both arrive, Then one job runs and the other gets `request-in-progress`.
- Given a provider failure with an unknown charge, When the job fails, Then the app names the failure, records `charge_state: "unknown"` and makes no automatic retry.
- Given a provider response with no `usage_characters`, When it returns, Then the app records `charge_state: "unknown"`, leaves `cost_usd` empty, stops the remaining batch and guesses no cost.
- Given a failed part with `charge_state: "none"`, When the creator retries, Then a new quote and confirmation are required and the app makes no claim that synthesis is free.
- Given a ready request whose file is corrupt or missing, When it is requested again, Then the app reports `asset-missing`; a rebuild needs a new quote and confirmation.
- Given a recorded cost above the confirmed amount for a part or the batch, When the result returns, Then the app records `unexpected-usage` and stops before the next paid call.
- Given a language without an owner `speech_live_languages` row, or Thai text without an exact `speech_live_texts` row, When a live send is requested, Then it refuses `language-not-approved` or `text-not-approved`; the smoke test has no bypass.
- Given the documented Thai and English final-aggregate fixtures, When the parser runs, Then it returns the fixture words, times and duration for both languages, and times keep microsecond precision.
- Given a fixture with a missing final packet, missing `data.subtitles`, missing `data.audio`, decreasing times or a non-zero `base_resp`, When the parser runs, Then it refuses with one sentence. It publishes nothing.
- Given a fake-provider cache row, When live mode looks up the same text, Then the fake row is not a cache hit and its audio is never served.
- Given the code base, When `npm run check` runs, Then no file outside `packages/ai` imports vendor speech code.

**Estimate:** L
**Priority:** Must

### Story V2: Preview the planned video before recording

**As a** scripted creator
**I want** to see and hear the planned video before I record
**So that** I fix the script and the storyboard before I sit in front of the camera

**Acceptance Criteria:**
- Given a script editor save before any take, When the creator starts a new planned preview, Then it reads the durable `editor_scripts` row, not browser state, and uses its canonical snapshot revision and settings hash. The snapshot uses the same `scriptSnapshot` serialization as `take-api`.
- Given a project with an earlier take and a changed editor script, When the creator starts a new planned preview, Then the preview uses the current editor snapshot; recorded resolution still uses the take snapshot.
- Given a script and a storyboard with beat anchors, When the creator chooses "Preview with my voice", confirms the batch quote, and the confirm job finishes, Then the build joins the ready parts and publishes the pointer. The creator picks a language first when the project language is `auto`. The animatic plays with the 2.0 s PREVIEW card first, the same frame-rounded timeline and brand settings as the export, and `talk` scenes show the camera placeholder.
- Given a changed beat, When the preview runs again, Then only that distinct part is missing and its price covers only that part; the other beats are cached.
- Given a failed beat in a preview, When the confirm job ends, Then every finished part stays ready; the failed part reports its charge state. `preview/build` refuses `speech-not-ready` until every part is ready and never synthesizes.
- Given a preview build whose script revision or settings hash changed during the job, When it finishes, Then it discards publication, reports `stale-preview-script` and leaves the old pointer and every file in place.
- Given two previews with the same script and settings but different audio bytes or word timings, When the second publishes, Then it gets a different preview identity and never shares the first transcript or pointer.
- Given a preview, When the creator exports it, Then the file opens with the 2.0 s "PREVIEW — synthetic voice" card and includes the normal title and outro. It passes the `verbal-video` checks: frames equal the complete preview plan, including the card once; 48 kHz stereo, about -16 LUFS.
- Given a preview player, resolver, look or pin, When it names an output time, Then that time includes the 2.0 s card first and uses the same frame-rounded scene and brand boundaries as the export.
- Given an unmatched end token, a restored second playing attempt, or a start word replaced by a punch-in, When the scene resolves, Then it reports `end-token-missing`, `ambiguous-attempt` or `replaced-words`; it never guesses a span.
- Given a beat cue without `cueScriptRevision` or with a different revision, When it resolves, Then it reports `stale-cue` and falls back to no cue, not to an even schedule.
- Given a recorded draft, When the creator opens the same storyboard, Then the beat anchors resolve to the kept attempts and the export uses the recording.
- Given a storyboard read with no `context`, When it loads, Then it uses the active recording exactly as today; a preview context is required only for synthetic playback.
- Given a script edit that changes a beat ID or revision, When the storyboard opens, Then the affected scene is visibly unresolved and export refuses with the scene ID; nothing is remapped.
- Given a locked scene whose beat no longer exists, When the preview or export runs, Then it refuses and names the scene.
- Given a schema 1 recording word anchor whose word IDs exist in the active transcript, When it loads, Then it resolves in memory and the read-only version does not change; an explicit save may persist the binding. A preview gives `recording-words`; a missing ID gives `unbound-words`.
- Given a `speaker-inset` scene in a preview, When it plays, Then its visual is full-frame and the plan says so.
- Given a disabled slide scene, When a preview plays, Then it shows the camera placeholder, not the saved slide.
- Given Thai and English scripts, When each is previewed with the fake provider, Then both work and their fixtures are covered by tests.

**Estimate:** XL
**Priority:** Must

### Story V3: Punch in a word or phrase

**As a** creator
**I want** to fix a wrong word or short phrase with my cloned voice
**So that** I keep a good take instead of recording it again

**Acceptance Criteria:**
- Given the Edit view, When the creator selects recorded words and chooses "Punch in", Then a panel shows the selected text, the correct-text field, the estimated quote, Hear and Insert.
- Given Hear, When the creator presses it, Then the server checks the transcript version before target resolution. A stale transcript refuses without a job. With a current version, the matched clip plays from ready parts. Hear never synthesizes. It writes the matched asset and the Hear record, and changes no sequence, source, storyboard or pointer.
- Given Insert with the exact heard clip, When it applies, Then one `punchIn` operation adds one `generated` item and its removed markers. The transcript marks the new words as generated. Undo restores the exact prior state.
- Given Insert after a text, target, transcript version, revision, heard settings hash or heard-clip change, When it arrives, Then the server refuses and the panel asks for a new Hear.
- Given a text over 25 words or more than one sentence, When the creator types it, Then the panel refuses before any call and shows the limit.
- Given a generated clip longer than 10 s, When the confirm job ends, Then the paid result stays cached, Hear and Insert are refused, and the panel shows the duration and "Edit text".
- Given a punch-in with two disjoint targets inside one clip, or with any kept material between targets, When it is submitted, Then the server refuses with one sentence.
- Given a cut inside a generated item, When it applies, Then the item splits and plays only the kept asset ranges; words stay asset-local and the two pieces get coherent `visualOffsetSeconds`. Undo restores it.
- Given a removed target replaced by a generated item, When the creator asks to restore it or a Swap tries to restore it, Then the app refuses while the generated item remains. Given the generated item is cut entirely, Then no replacement remains and restore or Swap may restore the source.
- Given a generated item at export, When it plays, Then the compiled item carries its identity, resolved cover and `visualOffsetSeconds`, the picture follows D12, the edge meets the D13 bounded fade, and the exported audio equals the heard asset.
- Given a silent or non-finite loudness measurement, When the match runs, Then it uses a finite side or a 0 dB fallback and never passes a non-finite gain.
- Given a card with exactly one unique short error span for a number or a substituted name, even when `no-good-attempt` also applies, When the creator chooses "Fix with my voice", Then the panel opens with the script text of that span.
- Given a card with two or more separate error spans, a missing or ambiguous name, a span longer than 25 words or 10 s, or more than one playing attempt, When the card shows, Then the action is disabled with the D14 sentence.
- Given an effective Swap or Cut, When the card is closed, Then the Fix action is absent. Undo reopens the card and the action returns; Redo closes it again.
- Given a punch-in from a card, When it applies, Then the card closes through the effective history and Undo reopens it. A Keep recorded after the punch-in is current; an older Keep is stale.

**Estimate:** XL
**Priority:** Must

## Non-Functional Requirements

- **NFR1. Cost safety.** No paid call without an estimated batch quote and one confirmation of it. `SPEECH_LIVE` is off by default. CI and every automated test use the fake provider, whose cache is separated by provider ID. Live calls need Daniel's written approval of the model, rate and fee, a per-language probe record and, for Thai, the exact text hash. No automatic live retry when a charge is unknown. The app stops before the next send if the recorded cost exceeds a confirmed part or batch amount.
- **NFR2. Pure functions.** Cover choice, request keys, batch quotes, limits, anchor resolution, generated-item validation, restore eligibility and source coverage are pure functions with tests.
- **NFR3. Jobs.** Generation, Hear, sound match and preview builds run in the job registry, never in a request handler or a React render. Heavy steps run inside the heavy lock in tests and demos.
- **NFR4. Languages.** Thai and English fixtures in every story. Thai text leaves the machine only after Daniel's Thai check.
- **NFR5. No invented timing.** The app never invents, spaces or estimates word times, never runs cloud ASR and never fetches a subtitle file. A refused timing refuses the result.
- **NFR6. Provider isolation.** No vendor speech code outside `packages/ai`. No provider SDK.
- **NFR7. Documented behaviour only.** The adapter sends only documented fields and reads only documented responses. An undocumented behaviour needs a new decision with evidence.
- **NFR8. Old paths.** Every existing operation, export and playback path passes its current tests at each phase boundary. A new item kind is added only with its consumers in the same phase.

## Acceptance Criteria (track level)

- The three stories meet their criteria; `npm run check`, the UX gate and `npm run e2e` pass with the fake provider.
- Thai and English each go from storyboard to an exported animatic, then from a recording to an exported video with one punch-in, in the e2e run.
- Sol (`openai/gpt-6.2-sol`) accepts every phase (one reviewer per round; Daniel, 2026-11-29).
- **Offline closeout is independent of live.** The track closes on the fake-provider criteria above.
- **Live is a separate owner gate.** One live timing check and one live smoke per language need Daniel's explicit cost approval. They sit in the deferred owner backlog. They are not a prerequisite of the fake-provider gate. If a language fails the timing check, live preview for that language stays off and a new decision records the next step. The Thai review and the public/release gate stay separate and unchanged.

## Out of Scope

- Voice cloning in the app, other voices, a voice library, voice upload.
- Lip-sync video generation for punch-ins.
- Punch-ins longer than one sentence or 10 seconds, whole-beat replacement, and punch-ins over generated audio.
- Automatic trimming of a long generated clip.
- Language detection or a silent `auto` fallback at speech generation.
- Local forced alignment as a fallback for missing provider timings (a future decision if the live check fails).
- Music generation (the MiniMax music API refuses this account).
- A second speech provider, provider SDKs, and any undocumented MiniMax field.
- Comments on a preview timeline.
- Automatic deletion or pruning of orphan or cache files without explicit owner approval.
