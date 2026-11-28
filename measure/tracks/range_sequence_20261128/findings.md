# Findings: Phase S1, the three risks

**Track:** `range_sequence_20261128`
**Started:** 2026-11-28
**Scratch directory:** `/home/daniebo/.cache/verbal-s1/` (outside the repository; nothing in it is committed)
**Rules:** every render, transcription and test command runs through the heavy lock with `TMPDIR=/home/daniebo/.cache/verbal-tmp`. No paid cloud transcription. The `mmx` speech calls are approved by Daniel for this test (2026-11-28) and are kept to the takes below.

---

## Test 1: Thai alignment

**Question:** Can the take aligner give the correct beat status for a Thai script? Today `normalizeToken` (`packages/takes/src/align.ts:29`) keeps only `a-z0-9`, so a Thai script gives zero tokens.

**Inputs:**
- One Thai script of six beats, one beat per line (`splitBeats` splits Thai only at a newline, because Thai sentences have no `.`, `!` or `?`). The topic is neutral (a train trip). It is internal test text, not company-facing text. Numbers are written as words. Beats are numbered b0 to b5.
- Three synthetic takes from `mmx speech synthesize` with the standard Thai voice (voice ID from the PR session). Each take reads a changed copy of the script, so the expected status of every beat is known before the run. The statuses follow `alignTake`: `good` at coverage 0.85 or more, `bungled` below it, `skipped` for a silent beat, `improvised` for a beat with no match whose slot holds other words.
  - **Take A:** b3 stops after its first half. b5 says "three thousand" for "five thousand". Expected: b3 `bungled`; b5 `good` with coverage under 1.0 (one wrong number does not reach the bungled rule: a known limit, recorded, not a failure); the others `good`.
  - **Take B:** b4 is left out. Expected: b4 `skipped`, the others `good`.
  - **Take C:** b2 is replaced by a different sentence. Expected: b2 `improvised`, the others `good`.
- Audio converted to 16 kHz mono WAV with FFmpeg.
- Script and take texts: `/home/daniebo/.cache/verbal-s1/thai/script.txt` and `take-a.txt`, `take-b.txt`, `take-c.txt`.

**Method:**
1. Transcribe each take with local Typhoon (`packages/ai`, windowed worker).
2. Run `alignTake(splitBeats(script), words)` with the current `normalizeToken`.
3. Run the same alignment with a Thai-aware tokenizer: `Intl.Segmenter("th", {granularity: "word"})`, built into Node 24 (no new dependency), lower case, punctuation removed, Latin and digits kept.
4. Compare each beat status with the expected status.

**Pass rule:** the Thai-aware tokenizer gives the expected status for at least 16 of the 18 beat checks (3 takes × 6 beats). The current tokenizer's result is the baseline.

**Result (2026-11-28): PASS.** The Thai-aware tokenizer gives 18 of 18 expected statuses. The current tokenizer gives 1 of 18: it calls b0 `improvised` and every other beat `skipped` in all three takes; its one match (Take B b4 `skipped`) is chance.

| Take | Expected | Thai-aware (status, coverage) |
|---|---|---|
| A | good, good, good, bungled, good, good | good 1.0, good 1.0, good 1.0, bungled 0.21, good 1.0, good 0.91 |
| B | good, good, good, good, skipped, good | good 1.0, good 1.0, good 1.0, good 0.86, skipped, good 1.0 |
| C | good, good, improvised, good, good, good | good 1.0, good 1.0, improvised, good 0.93, good 1.0, good 1.0 |

- Voice: `Thai_female_1_sample1` (`mmx` 1.0.29). The PR session had not answered with the standard voices; the choice does not change the test.
- Typhoon wrote 64, 66 and 75 words for the three takes, in 7 s for all three.
- **Near miss:** Take B b3 scored 0.86 against the 0.85 rule. Typhoon split "เชียงใหม่" in two, added the filler "อะ", and wrote "เล็กๆ" as "เล็ก เล็ก". The script-first track must normalise the repeat mark `ๆ` and join split tokens before matching.
- **Known limit, confirmed:** one wrong number (Take A b5, "three thousand" for "five thousand") scores `good` at 0.91. The script-first track needs a rule for wrong numbers and names.
- Evidence: `/home/daniebo/.cache/verbal-s1/thai/align-result.json`, `words-{a,b,c}.json`.

---

## Test 2: Half words at cuts

**Question:** How often does a cut at a fixed source time fall inside a word when the transcript changes? This decides the projection rules (spec "Projection rules").

**Inputs:** the three Test 1 takes joined into one 68.7 s file, so the window seams differ. Two transcripts of it from free, local runs: Typhoon with a 30 s window and 1 s overlap, and Typhoon with a 10 s window and 2 s overlap. This machine has no whisper binary (only `ggml-small.bin`).

**Method:**
1. Choose 20 cut boundaries with the boundary rule on transcript 1.
2. Project the same source times onto transcript 2 with the midpoint rule.
3. Count each boundary that falls strictly inside a word of transcript 2 (a half word), and each word whose kept state changes.

**Pass rule:** none. This test measures. It proposes the final projection rules (partial words, equal distance, a new transcript version) for the S1 contract approval.

**Result (2026-11-28):** the two runs give different transcripts (206 and 211 words), so the test sees a real transcript change. Ten cuts (20 boundaries) on transcript 1, projected onto transcript 2:

| Boundary rule | Half words in transcript 2 | Words that change kept state |
|---|---|---|
| Gap midpoint, at most 0.05 s from the word edge (spec) | 2 of 20 | 1 |
| Raw word edges | 4 of 20 | 4 |

**Proposed rules (unchanged from the spec):** keep the gap-midpoint boundary rule with the 0.05 s cap, the midpoint rule for kept words, "earlier wins" at equal distance, and the same rules for a new transcript version. A word that crosses a boundary follows its midpoint; the view does not mark it in this track. Evidence: `/home/daniebo/.cache/verbal-s1/thai/halfword-result.json`, `halfword-words.json`.

---

## Test 3: Render speed

**Question:** Can one Remotion composition render a long take with an overlay fast enough to be the export path of the live renderer track? The only measurement today is 10.6 s for 3 s of slides at 320×180 (`measure/tech-stack.md`).

**Inputs:** a 10-minute 1080p30 source made with FFmpeg `lavfi` (`testsrc2` and a sine tone). One composition: the source as video, and one title card over the first 5 seconds.

**Method:** render with `renderMedia` to H.264 under the heavy lock, with the system Chrome (as `tools/remotion/render.mjs` does). Measure the wall time. Measure the peak memory as the largest sum of resident memory over the whole process group (Node, Chrome and FFmpeg), sampled every 500 ms. `/usr/bin/time -v` reports only the largest single process, so it misses the Chrome helper processes. The scratch composition uses the `tools/remotion` packages through a symlink; nothing in the repository changes.

**Pass rule:** the wall time is 20 minutes or less (two times real time), and the peak memory is under 1,500 MB.

**Result (2026-11-28): FAIL on both limits.** Remotion 4.0.545, system Chrome, 12 CPU cores, 31 GB RAM.

| Run | Frames | Result | Wall time | Peak memory (PSS, whole tree) |
|---|---|---|---|---|
| Smoke, 10 s of the same composition | 300 | Finished | 41.1 s render (7.3 frames/s, 4.1× real time) | 4,522 MB (17 processes) |
| Full, 600 s, default settings (6 tabs, 30 s timeout) | 18,000 | Stopped: a frame fetch from the source passed the delayRender timeout at 19.4 s of video | 143 s | 6,025 MB |
| Full, 600 s, 4 tabs, 120 s timeout | 18,000 | Stalled at 0% for 15 minutes at about 5% CPU; stopped by the orchestrator | — | — |

- At the smoke rate, a 10-minute take needs about 41 minutes (4.1× real time). The limit is 20 minutes.
- The memory is three to four times the 1,500 MB limit for a 10-second render.
- Evidence: `/home/daniebo/.cache/verbal-s1/render/result-smoke.json`, `result-full.json`, `full-run.log`, `full-run2.log`.

---

## Decision for the next tracks

| Track | Result | Reason |
|---|---|---|
| Script-first recording | **Go with a change** | Test 1 passes with `Intl.Segmenter("th")` (18/18). Changes: replace `normalizeToken` in `packages/takes/src/align.ts` with the Thai-aware tokenizer; normalise the repeat mark `ๆ` and join split tokens before matching (Take B b3 near miss); add a rule for a wrong number or name, which the coverage rule calls `good` (Take A b5). |
| Reference for both tracks (PM, Task VWZ1b0FKTmVJTVlaOHVoUg, 2026-11-28) | Read before speccing | Scarlet (github.com/Forward-Future/scarlet, MIT) edits a cut list and renders only the seconds around each change, stitching the rest from cached segments. That is the FFmpeg-side alternative to a full Remotion render (Test 3). Also study its "Needs review" Keep/Revise/Reject cards (script-first take choices, cleanup review), its Markdown skills format and its MCP agent bridge. Copy no code without its MIT notice. |
| One live renderer | **Go with a change** | Test 3 fails: Remotion cannot be the export path for a full-length take on this machine (4.1× real time, 4.5–6 GB, timeouts). Change: use `@remotion/player` for the live preview only. Export stays on FFmpeg from `compileSequence`. Remotion renders only short overlay items (slides, title cards, captions) as separate clips that FFmpeg composites, which matches the current "Remotion emits frames; FFmpeg composites" rule in `AGENTS.md`. |
