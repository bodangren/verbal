# Tech Debt

> The retired Go/GTK4 entries were removed on 2026-11-28 to keep this file within its 50-line limit; they remain in git history (before commit `39a7584`).

## TypeScript Implementation (current)

### Low Severity

- **Local transcription is unverified against a real CLI** — ~~this machine has no such binary, so only the fake runner and fixture output are tested~~ [partially resolved 2026-11-24: real whisper.cpp runs transcribed Thai in dogfood runs 2–3, so the argv path, 16 kHz WAV extraction and JSON parsing are exercised]. Fork-specific JSON shapes and other binaries remain unconfirmed. The remaining Thai quality limit is a model problem, evaluated in `thai_stt_20261125`; Typhoon ASR Realtime is the better engine. [severity: medium, tracked: local_transcription_20261121, thai_stt_20261125]
- ~~**No composed application page yet**~~ — [resolved: 2026-11-20 — the page now wires project → import → transcript → storyboard → preview → patch → export, verified over live HTTP.] [severity: medium, tracked: storyboard_compositor_20261120]
- **Export always re-encodes** — `buildExportArgs` trims and concatenates every kept range in one filter graph. That is frame-exact, but it re-encodes the whole output. Stream copy (`-c copy`) can only cut on keyframes, so it needs keyframe probing (`ffprobe -skip_frame nokey`) plus a segment-and-concat path. Deferred until export speed matters; correctness first. [severity: low, tracked: rewrite_ts_vinext_20261120]
- **Slide renders use the exact scene duration** — the slide content hash includes `durationSeconds`, so nudging an anchor re-renders that scene even when the visual is unchanged. The intended fix is to render a natural length plus a hold tail and trim at composite time. Deferred until preview latency matters. [severity: low, tracked: storyboard_compositor_20261120]
- ~~**Generated assets are never pruned**~~ — [resolved: 2026-11-21 — `planAssetPrune` keeps referenced assets and user uploads and prunes unreferenced generations past a 24h threshold; `POST /api/storyboard/prune` reports the plan and deletes only with `apply`, and the page requires a report before the delete click. Pruning is explicit, not automatic. [severity: low, tracked: asset_pruning_20261121]

- **Capture and assembly outputs are stored twice** — after registration, the take or assembly output stays in `assets/` and a copy sits at `assets/sources/<hash><ext>`. Moving a Verbal-made file instead of copying it would halve the disk use. [severity: low, tracked: range_sequence_20261128]
- **Storyboard preview still uses anchor spans** — export places each scene by its compiled slice, but the preview's slide render uses the planPreview anchor span and can refuse reversed anchors (S6-17). [severity: medium, tracked: deliver_preview_20261122]
- **Two storyboard scenes on one anchor word** — the later scene gets an empty slice and the export skips it without a message. [severity: low, tracked: range_sequence_20261128]
- **Storyboard and plain export round at different rates** — storyboard at its geometry fps, plain export at the source fps; their ranges are equal only when the two rates match (spec decision). [severity: low, tracked: range_sequence_20261128]
- **Undo and Redo names walk the log** — `view()` and undo/redo find the target by walking the operation log (about 20 ms at 2,000 operations); a stored stack would make it constant. [severity: low, tracked: range_sequence_20261128]
- **Linked sources are checked by size and modification time only** — a same-size edit with a reset mtime passes (spec D3). [severity: low, tracked: range_sequence_20261128]
- **Walkthrough keeps dead `mediaImported` branches** — media import is now required, so those branches always run. [severity: low, tracked: range_sequence_20261128]
- **Slide cache ignores the template source** — `slideRequestHash` (`packages/compose/src/slides.ts`) keys on template name, props, duration and size, not on the template code, so a template edit keeps serving old frames until `cache/slides` is cleared. Add a renderer or template-source version to the hash. [severity: medium, tracked: motion_graphics_demo_20261128]
- **Preview positions still use anchor spans** — scene durations now come from the export's compiled slices, but start and end positions in the preview do not, and the preview does not pass the source fps and length to the slicer. [severity: low, tracked: deliver_preview_20261122]
- **WebM segment joins warn about Opus timestamps** — the stream-copy join of Opus steps logs timestamp warnings and one packet error at segment boundaries; the decoded audio is intact (Sol AUD-02). Check the Opus pre-skip at each boundary, or re-encode audio in the join for WebM. [severity: low, tracked: export_audio_format_20261128]
