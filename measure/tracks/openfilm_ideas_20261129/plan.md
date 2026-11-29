# Plan: OpenFilm Ideas (Top 3)

**Created:** 2026-11-29
**Order:** after `script_first_20261128` (PM, 2026-11-29: "Add one card after your current work").
**Source:** PM, 2026-11-29, from Daniel's question; review at `/home/daniebo/Desktop/handoff/openfilm-ideas-2026-11-29/ideas-to-steal.md` (OpenFilm, https://github.com/openfilm/openfilm, MIT).
**Gates:** light (PM): each task ends with Red/Green tests and the targeted checks; each phase ends with the full `npm run check` through the heavy lock; one Sol read-only review at the end of the card. No spec review.
**Models:** pick from `ra-quota status` per dispatch (approved worker models only).
**Licence:** copy ideas, not code. Any copied OpenFilm code keeps its MIT notice. Never name anything "OpenFilm" or a confusable name in Verbal (trademark).

## Contracts (short)

- **Link form:** `verbal:<project-root>#t=<seconds>`, `#scene=<sceneId>`, `#word=<wordId>`, optional `&xywh=<x>,<y>,<w>,<h>` (pixels in output geometry). `t` is output time of the exported video, brand cards included.
- **Resolver:** `GET /api/resolve?root=&t=` (also `&scene=` or `&word=`) returns `{ t, sceneId, sceneIndex, sceneStart, sceneEnd, wordIds, sequenceItemId, cueWordIds, link }`, built on `computeSceneSlices` (`apps/web/server/talk-ranges.ts`). A brand card returns `{ brand: "title" | "outro" }`. A round trip (link → resolve → link) returns the same scene and word.
- **Human layer:** `Scene.locked?: boolean`, `Scene.disabled?: boolean`. A disabled scene is skipped in preview and export (its words play as a talk scene). `PUT /api/storyboard` takes `expectedVersion` (sha256 of the saved document) and answers 409 with the current document and version when it differs.

## Phase 1: Pointing links and the resolver

- [x] Task: Link parse and format (pure, `packages/storyboard`), with round-trip tests. `bc5fcfd`. Evidence: 61 link tests, 129 package tests, typecheck, lint and formatting pass. Canonical links percent-encode roots and IDs; decimal values round-trip, including values with small or large magnitudes.
- [x] Task: `GET /api/resolve` on `computeSceneSlices`, brand cards, `xywh` passed through; route tests. `e06ce6d`. Evidence: 109 related tests pass, typecheck, lint and formatting pass. Clip identity comes from played ranges. Duplicate query values are refused. The resolver uses the current planned export and default brand/fps; custom settings must match on each call. Source probe differences can change a boundary by less than one frame.
- [x] Task: `api.mjs resolve <link>` in the `verbal-video` skill, and the skill tells agents to answer with links. Evidence: `~/.agents/skills/verbal-video/scripts/api.mjs`, `scripts/api.test.mjs`, `SKILL.md`, `references/api.md`; six Node tests pass, syntax and usage checks pass. The CLI uses the local resolver and accepts the same export settings.
- [x] Task: Load `packages/storyboard/src/comments.ts` from `<project>/comments.json`; a comment anchored by link resolves to its scene and word. `bba0248`. Evidence: 36 comments and resolver tests pass, typecheck, lint and formatting pass. Missing comments return an empty list; stale anchors keep their comment and an unresolved result. Canonical numeric selectors and shared export settings validation apply to comments.
- [x] Task: Phase 1 gate — `npm run check` through the heavy lock. Evidence: 2,661 tests pass, 6 skipped; typecheck, lint and build pass on `a3039c7`.

## Phase 2: Fast look

- [x] Task: `verify.sh`: `blackdetect`, `freezedetect`, loudness gap to -16 LUFS, `--json`, one exit code; the handoff section of the skill lists these lines. Evidence: `~/.agents/skills/verbal-video/scripts/{verify.sh,verify-report.py,verify.test.mjs}`, `SKILL.md`, `references/sound.md`. 12 tests pass (including real healthy, black and frozen clips); syntax check passes. Exit 0 pass, 1 review, 2 failure. Fresh per-run evidence preserves earlier files; freeze to end of video reports the full duration.
- [x] Task: `look scene <id> [cueWordId|seconds]`: one Remotion frame for that scene through the slide cache, prints the PNG path; time to first picture recorded. `4b49099`. Evidence: 261 related tests pass, 3 skipped, typecheck and lint pass; CLI and skill updated. A real 1280 × 720 frame at cue 1 s rendered in 1,838 ms; cache hit 0 ms. PNG viewed by the parent. The still key hashes current renderer source, and publication uses a complete temporary PNG. Non-slide scenes return an explicit unsupported result.
- [x] Task: Phase 2 gate — `npm run check` through the heavy lock. Evidence: 2,686 tests pass, 7 skipped; typecheck, lint, build and `npm run e2e` pass on `da3682e`.

## Phase 3: Human layer

- [x] Task: `locked` and `disabled` scene flags in types, validation, preview and export. `017313a`. Evidence: 421 tests pass, 2 skipped; typecheck and lint pass. Disabled scenes keep their speech and render as talk in preview/export. Resolver omits disabled cues; look refuses disabled slides. Locked flag persists for the next rebuild task.
- [x] Task: `expectedVersion` on `PUT /api/storyboard` with 409 and the current document; client and route tests. `8d6e4eb`. Evidence: 2,703 tests pass, 7 skipped; typecheck, lint, build and both browser walkthroughs pass. GET/PUT return document and canonical SHA-256 version; compare/write share a project lock. Conflict retains local text and offers reload. Image/video commits preserve intervening saves. Existing callers and skill reference updated.
- [x] Task: `storyboard-example.mjs` reads the saved document, keeps locked scenes, logs "skipped N locked scenes: …"; a test shows a hand edit surviving an agent rebuild. Evidence: `~/.agents/skills/verbal-video/scripts/{storyboard-example.mjs,storyboard-example.test.mjs}`, `SKILL.md`, `references/api.md`; seven merge tests pass, 13 combined CLI tests pass, offline dry-run and syntax checks pass. The merge keeps exact locked scenes, including unmatched ones; 409 stops the save.
- [x] Task: Phase 3 gate and Sol read-only review of the card; fix every finding. Evidence: Sol accepted round 2 on `e697d35`; final gate passed.
    - [x] Sol round 1 on `4e68333`: ACCEPT WITH FIXES. High: first scene starts at frame zero but reports the anchor time; leading words are absent or shifted. Medium: a save response can overwrite text entered while saving. No other material findings.
    - [x] Phase 3 gate on `4e68333`: 2,703 tests passed, 7 skipped; typecheck, lint, build, both browser walkthroughs and 25 skill tests passed.
    - [x] Fix both findings `0b20252`: first frame-rounded slice starts at zero; leading word links resolve. A save adopts the new version and preserves newer text. Evidence: four Red failures, 62 targeted tests pass; full worker gate 2,707 tests pass, 7 skipped.
    - [x] Repeat final gate and Sol review on committed fixes. Evidence: `e697d35`, 2,707 application tests pass, 7 skipped; typecheck, lint, build, both walkthroughs and 25 skill tests pass. Sol ACCEPT; both findings resolved.

## Backlog (outside the Top 3 acceptance)

- `.vtt` captions per language from the sequence words (Thai line-break rule; Thai text goes to Daniel's Thai check before it leaves the machine). Future track.
- A small CC0 sound set (bed, stamp, tick, whoosh): check each file's licence record before use, store it with a licence note. Future track.
