# Spec: Voice Clone Preview and Punch-In

**Track:** `voice_clone_20261129`
**Type:** feature (story-shaped)
**Created:** 2026-11-29
**Order:** after `script_first_20261128` (Daniel, 2026-11-29).
**Source:** Daniel, 2026-11-29: "We have my voice clone. I want to use it for two things: 1. previews of the planned video before webcam recording; and 2. spot ("punch in") edits." Choices on 2026-11-29: animatic preview; cover a punch-in automatically; words and short phrases only; after Script-First.

## Overview

**Sprint goal:** Before recording, the creator sees and hears the planned video: the creator's cloned voice reads the script, and the storyboard plays with its slides and templates. After recording, the creator fixes a wrong word or phrase without a new take: the cloned voice says the correct text, and a cutaway covers the picture while it plays.

**Today:** narration with the clone works only outside the app (`~/.cache/voice-clone/mm_tts.py`, the `verbal-video` skill). The product has no speech generation. A storyboard anchors to transcript words, so it needs a recording before it can play. A wrong number in a take needs a new take or a cut.

**Main user:** Daniel, a scripted Thai and English creator with a MiniMax voice clone (`moss_audio_30c60331-eb22-11f1-a529-aac3beb84f85`).

## Decisions

- **D1. One speech provider contract.** `packages/ai` adds `SpeechProvider.synthesize({ text, voiceId, language, emotion?, speed?, pauses? })`. It returns an audio file, its duration and word timings. MiniMax `speech-2.8-hd` is the first provider. No vendor code exists outside `packages/ai` (Architectural Mandate). Tests use a fake provider.
- **D2. Cost before every paid call.** Each generation request shows its character count and cost, and runs only after the creator confirms (NFR4 of the range-sequence and Script-First tracks). The provider caches each result by a hash of text, voice, language, settings and model, so a repeat costs nothing. A cache hit needs no confirmation.
- **D3. The creator's own voice only.** The voice ID is a project or user setting. The app offers no voice cloning and no voice library. The settings text says that the voice must be the creator's own voice.
- **D4. Script-anchored scenes.** In a script-first project, a storyboard scene may anchor to script beats (`startBeatId`, `endBeatId`) and cue to a script token (`cueTokenIndex` inside a beat), instead of transcript words. The export and preview resolve beat anchors against the active source: the preview source before recording, the draft after recording (Script-First D5 maps each beat to its kept attempt). One storyboard therefore serves the preview and the final video.
- **D5. The preview source.** "Preview with my voice" generates one call per beat (the narration recipe: per-beat emotion and speed, 0.7 s between beats), joins the parts, and normalizes the result to -16 LUFS. It registers the result as a source with origin `preview`, and its transcript comes from the provider's word timings (no ASR). A preview source never becomes the draft source, and the app labels it "Preview (synthetic voice)" everywhere.
- **D6. The animatic.** The preview plays the storyboard over the preview source. A `talk` scene shows a placeholder card ("Camera: <beat text>") instead of video. Slides, templates, word cues and the brand cards play as in an export. The preview can be exported; the exported file starts with a "PREVIEW — synthetic voice" card.
- **D7. Punch-in operation.** A punch-in replaces a selected word range with a generated clip. It is one new sequence operation, `punchIn { targets: Target[], assetId, text, cover }`: it removes the target range (a removed-range marker, as a cut) and inserts a `generated` item at that place. Undo, Redo and reload work as for any operation. The generated audio is an asset in `assets/generated/<sha256>` with a JSON record (`source: "speech"`, text, voice, model, cost).
- **D8. Size limit.** One punch-in holds at most one sentence: 25 words or 10 seconds of generated speech, whichever is shorter. A longer request is refused with the limit in one sentence.
- **D9. The automatic cover.** While a generated item plays, the export shows a cutaway: the slide of the storyboard scene at that place when the scene is a slide; else the scene's b-roll or image; else a full-frame text card with the punched words in the brand style. The creator can change the cover of one punch-in to "keep the picture" in the storyboard. The cover rule is a pure function with tests.
- **D10. Sound match.** The generated clip is normalized to the loudness of the surrounding 10 s of the source. Room tone from the nearest pause of the source (at least 0.4 s) loops under the clip. Each edge gets a 20 ms crossfade. All of this is local FFmpeg work in the job registry.
- **D11. Fix from a review card.** A Script-First review card with a `number` or `name` reason offers "Fix with my voice". The punch-in starts with the beat's script text for the wrong passage, and the creator can edit the text before generation.
- **D12. Thai.** Thai text uses the same voice with `language_boost: "Thai"`. Thai material that leaves the machine still needs Daniel's Thai check (company rule); the app itself does not block it.

## Stories

### Story V1: A speech provider with cost and cache
**As a** creator
**I want** speech generation to show its cost and never charge twice for the same text
**So that** I use my voice clone without surprises

**Acceptance Criteria:**
- Given a generation request, When it is not cached, Then the app shows the character count and cost and runs only after confirmation.
- Given the same text, voice, language, settings and model, When it is requested again, Then the cached result returns without a call and without confirmation.
- Given a provider failure (HTTP error, quota, empty audio), When it happens, Then the job reports it in one sentence with a next step and charges nothing again on retry of a cached part.
- Given the code base, When `npm run check` runs, Then no file outside `packages/ai` imports vendor speech code.

**Estimate:** M
**Priority:** Must

### Story V2: Preview the planned video before recording
**As a** scripted creator
**I want** to see and hear the planned video before I record
**So that** I fix the script and the storyboard before I sit in front of the camera

**Acceptance Criteria:**
- Given a script and a storyboard with beat-anchored scenes, When the creator chooses "Preview with my voice" and confirms the cost, Then a preview source is generated, and the animatic plays: the voice reads each beat, slides and templates appear on their cues, and `talk` scenes show the camera placeholder.
- Given a changed beat, When the preview runs again, Then only the changed beat is generated again (cache), and the cost shows only that beat.
- Given the preview, When the creator exports it, Then the file starts with the "PREVIEW — synthetic voice" card, and the export checks of the `verbal-video` skill pass (frames equal the plan, 48 kHz stereo, about -16 LUFS).
- Given a recorded draft (Script-First), When the creator opens the storyboard, Then the same beat-anchored scenes resolve to the kept attempts, and the export uses the recording, not the preview.
- Given Thai and English scripts, When each is previewed, Then both work (fake provider in tests, one live smoke test per language with Daniel's approval of its cost).

**Estimate:** L
**Priority:** Must

### Story V3: Punch in a word or phrase
**As a** creator
**I want** to fix a wrong word or short phrase with my cloned voice
**So that** I keep a good take instead of recording it again

**Acceptance Criteria:**
- Given the Edit view, When the creator selects words and chooses "Punch in", Then a panel shows the selected text, a text field with the correct text, the cost, Hear, and Insert.
- Given Hear, When the creator presses it, Then the clip plays with the sound match (D10) before anything changes in the sequence.
- Given Insert, When the creator presses it, Then one `punchIn` operation applies; the transcript shows the new words marked as generated; Undo restores the original words exactly.
- Given a request over the limit (D8), When the creator types it, Then the panel refuses it in one sentence and shows the limit.
- Given the export, When a generated item plays, Then the picture shows the automatic cover (D9), the sound has no gap or click at either edge, and the loudness stays within 1 LU of the surrounding 10 s.
- Given a Script-First review card with a `number` or `name` reason, When the creator chooses "Fix with my voice", Then the punch-in panel opens with the script text of that passage.

**Estimate:** L
**Priority:** Must

## Non-Functional Requirements

- **NFR1.** No paid call without the cost preview and confirmation. Tests and CI use the fake provider only. Live calls need Daniel's approval of their cost.
- **NFR2.** Cover choice, cache keys, size limits and anchor resolution are pure functions with tests.
- **NFR3.** Generation, sound match and preview builds run in the job registry, never in a request handler or a React render; heavy steps run inside the heavy lock in tests and demos.
- **NFR4.** Thai and English fixtures in every story.

## Acceptance Criteria (track level)

- The three stories meet their criteria; `npm run check`, the UX gate and `npm run e2e` pass.
- One Thai and one English script go from storyboard to an exported animatic, then from recording to an exported video with one punch-in, in the e2e run (fake provider), and once live with Daniel's cost approval.
- Sol (`openai/gpt-6.2-sol`) accepts every phase: the provider, the operation, the export, the preview and the punch-in panel (one reviewer per round; Daniel, 2026-11-29).

## Out of Scope

- Voice cloning in the app, other voices, a voice library.
- Lip-sync video generation for punch-ins.
- Punch-ins longer than one sentence, and whole-beat replacement.
- Music generation (the MiniMax music API refuses this account).
