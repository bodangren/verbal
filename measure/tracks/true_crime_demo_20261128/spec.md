# Spec: True Crime Demo and Story Templates

**Track:** `true_crime_demo_20261128`
**Type:** feature (demo-driven)
**Created:** 2026-11-28
**Source:** Daniel, 2026-11-28: "Can you rewrite the demo video as kind of a 'true crime' video with my tts voice. Make up any details to cover what you think are sensitive info. Make the graphics far more interesting and engaging than they were in the last one. I want to see what this tool can do currently. Press the nitrous for me."

## Goal

A short true-crime video, about two minutes long, made with Verbal's own workflow. Daniel's cloned voice narrates it. Word-timed motion graphics carry the story.

## Decisions

- **D1. A fictional case.** The names, places, company, money and events are invented ("The Halloway Ledger", Port Ellery, 1998). The Kim Chiu footage is not used: a made-up crime story over a real, named person attaches invented accusations to her. An opening card says that the story is fictional.
- **D2. Narration.** MiniMax `speech-2.8-hd`, Daniel's English clone `moss_audio_30c60331-eb22-11f1-a529-aac3beb84f85`, `language_boost` English (PM, 2026-11-28). Daniel asked for it, so the call is authorized. The script is English, so no Thai check applies.
- **D3. The source.** The narration is muxed with a locally made CCTV-style b-roll (FFmpeg, no stock footage, no paid video generation). Verbal imports it, transcribes it locally, and every graphic is anchored to the words it illustrates.
- **D4. New story templates.** These are Remotion compositions in `tools/remotion/src`, full-frame, with their own dark backgrounds: `crime-title`, `stat-counter`, `case-file`, `timeline`, `evidence-board`, `redacted-document`, `map-pin` and `typewriter-letter`. Each one spreads its reveal over the scene length and holds the end state. Pure timing helpers get unit tests.
- **D5. Local only.** The video goes to the PM for Daniel's Drive and Task. It is not published.

## Acceptance

- `npm run check` passes with the new templates. The Remotion smoke render passes.
- The export matches its plan frame count and has stereo audio (the export audio format fix) with no noise.
- Opus reviews the stills of every template: no clipped text, and every animation reads at a glance.
