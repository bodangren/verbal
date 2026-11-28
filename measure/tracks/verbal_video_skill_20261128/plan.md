# Plan: verbal-video skill (light card)

**Created:** 2026-11-28
**Source:** Daniel, 2026-11-28: "We need to create and update a verbal-video skill with best practices."
**Rules:** light card (no spec, no review gates). The skill lives outside the repository: `~/.agents/skills/verbal-video/`, linked from `~/.claude/skills/verbal-video`.

## Phase 1

- [x] Task: Write the skill (SKILL.md, references, scripts) from the 2026-11-28 demos
    Evidence: `~/.agents/skills/verbal-video/` (SKILL.md; references: narration, sound, templates, api, known-gaps, changelog; scripts: heavy-server.sh, api.mjs, narrate.py, broll.py, score_local.py, storyboard-example.mjs, export.mjs, verify.sh); linked at `~/.claude/skills/verbal-video`; the harness lists the skill.
- [x] Task: Dry-run the scripts against the true-crime project and fix what breaks
    Evidence: `~/.cache/verbal-skill-test/`: `api.mjs words` (224 words), `storyboard-example.mjs --dry`, `heavy-server.sh … api.mjs preview` (127.6 s), `score_local.py` (bed -32 dBFS RMS), `verify.sh` on the v2 video (4,008 frames = plan, stereo, -15.3 LUFS, 9 repeats, sheets written). Fixed before the run: a valid brand without cards; the cue sheet grid sized to its frames.
- [x] Task: Keep it current: add lessons after each video (standing rule in the skill)
    Evidence: SKILL.md section 6 and `references/changelog.md`.
