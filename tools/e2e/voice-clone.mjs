import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rendererEnvironment } from "../remotion/environment.mjs";

/**
 * Shared checks for the offline voice journey (V5-1). The browser walkthrough
 * calls these; `voice-clone.test.mjs` covers the pure helpers with fixtures.
 *
 * A failure throws an Error whose message names the journey, the language and
 * the violated contract, in the walkthrough's style.
 */

function fail(name, message) {
  throw new Error(`${name}: ${message}`);
}

function assertPlanSteps(name, output) {
  const steps = output?.steps;
  if (!Array.isArray(steps)) {
    fail(name, "the preview plan has no steps array");
  }
  return steps;
}

/**
 * Checks the preview plan carries exactly one PREVIEW card: first, for the
 * contract seconds, with the contract label. Returns the expected export
 * frame count and the plan fps.
 */
export function previewCardCheck(
  name,
  output,
  expectedLabel = "PREVIEW — synthetic voice",
  expectedSeconds = 2,
) {
  const steps = assertPlanSteps(name, output);
  const cards = steps.filter((step) => step.kind === "preview-card");
  if (cards.length !== 1) {
    fail(name, `the preview plan must hold exactly one PREVIEW card, got ${cards.length}`);
  }
  const card = steps[0];
  if (card.kind !== "preview-card") {
    fail(name, `the PREVIEW card must be the first plan step, got ${card.kind}`);
  }
  for (const bound of [card.startSeconds, card.endSeconds]) {
    if (!Number.isFinite(bound)) {
      fail(
        name,
        `the PREVIEW card needs finite boundaries, got ${card.startSeconds} to ${card.endSeconds}`,
      );
    }
  }
  if (card.startSeconds !== 0) {
    fail(name, `the PREVIEW card must start at 0, got ${card.startSeconds}`);
  }
  const durationSeconds = card.endSeconds - card.startSeconds;
  if (Math.abs(durationSeconds - expectedSeconds) > 1e-6) {
    fail(
      name,
      `the PREVIEW card must run ${expectedSeconds.toFixed(1)} s, got ${durationSeconds} s`,
    );
  }
  if (card.label !== expectedLabel) {
    fail(
      name,
      `the PREVIEW card must be labeled ${JSON.stringify(expectedLabel)}, got ${JSON.stringify(card.label)}`,
    );
  }
  if (!Number.isInteger(output.totalFrames) || output.totalFrames <= 0) {
    fail(name, `the preview plan has no usable totalFrames, got ${output.totalFrames}`);
  }
  if (!Number.isFinite(output.fps) || output.fps <= 0) {
    fail(name, `the preview plan has no usable fps, got ${output.fps}`);
  }
  return { totalFrames: output.totalFrames, fps: output.fps };
}

/**
 * Reads the PREVIEW card truth from the product source: the label and the
 * seconds in `packages/compose/src/preview.ts`. The walkthrough passes these
 * into the plan check and the reference render, so the expected picture comes
 * from the product contract instead of a copied literal.
 */
export function previewCardSpec() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const file = path.join(root, "packages", "compose", "src", "preview.ts");
  let source;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    fail("walkthrough", `cannot read the preview card contract at ${file}`);
  }
  const label = /export const PREVIEW_CARD_LABEL = "((?:[^"\\]|\\.)*)"/.exec(source)?.[1];
  const seconds = Number(/export const PREVIEW_CARD_SECONDS = ([0-9.]+)/.exec(source)?.[1]);
  if (typeof label !== "string" || label.length === 0 || !Number.isFinite(seconds)) {
    fail("walkthrough", `cannot parse the preview card contract in ${file}`);
  }
  return { label, seconds };
}

/**
 * Checks the export provenance names the preview. The walkthrough export
 * writes `{ preview: true, previewLabel }`; the storyboard export writes
 * `{ preview: { label, ... } }`. Both shapes pass.
 */
export function previewProvenanceCheck(name, manifest) {
  const label =
    typeof manifest?.preview === "object" && manifest.preview !== null
      ? manifest.preview.label
      : manifest?.previewLabel;
  if (!manifest?.preview && !manifest?.previewLabel) {
    fail(name, `the export provenance names no preview: ${JSON.stringify(manifest).slice(0, 200)}`);
  }
  if (typeof label !== "string" || !label.includes("PREVIEW")) {
    fail(name, `the export provenance carries no PREVIEW label, got ${JSON.stringify(label)}`);
  }
  return label;
}

/**
 * Checks the edited sequence holds exactly one generated item and names the
 * D12 cover its project implies: these recording projects have no storyboard
 * scenes, so rule 4 applies and the cover is a text card with the punched
 * text. The audio-free cover choice itself (`auto`) is unit-tested in
 * chooseCover; the walkthrough pins that the edited state feeds it exactly
 * one generated item with the right text.
 */
export function generatedCoverCheck(name, view, storyboard, expectedText) {
  const generated = (view.items ?? []).filter((item) => item.kind === "generated");
  if (generated.length !== 1) {
    fail(name, `the punch-in must leave exactly one generated item, got ${generated.length}`);
  }
  const item = generated[0];
  if (item.cover !== "auto") {
    fail(name, `the generated item must keep the automatic cover, got ${item.cover}`);
  }
  if (item.text !== expectedText) {
    fail(
      name,
      `the generated item must speak the punched text ${JSON.stringify(expectedText)}, got ${JSON.stringify(item.text)}`,
    );
  }
  // D12 picks a slide or generated-asset cover only from an enabled scene
  // with that visual; a talk scene (like the recording projects carry) falls
  // through to rule 4, the text card with the punched text.
  const scenes = storyboard?.document?.scenes ?? storyboard?.scenes ?? [];
  const covering = scenes.filter(
    (scene) =>
      !scene.disabled &&
      (scene.visual === "slide" ||
        ((scene.visual === "generated-image" || scene.visual === "generated-video") &&
          scene.assetId !== undefined)),
  );
  if (covering.length > 0) {
    fail(name, `the D12 cover would come from a slide or asset scene, got ${covering[0].visual}`);
  }
  return `text-card:${item.text}`;
}

/**
 * Compares two transcript word lists element by element: same ids, same text,
 * and the same generated and removed markers.
 */
export function wordsEqual(actual, expected) {
  if (actual.length !== expected.length) return false;
  return actual.every(
    (word, index) =>
      word.id === expected[index].id &&
      word.text === expected[index].text &&
      Boolean(word.generated) === Boolean(expected[index].generated) &&
      Boolean(word.removed) === Boolean(expected[index].removed),
  );
}

export function assertSameWords(name, actual, expected, what) {
  if (!wordsEqual(actual, expected)) {
    fail(
      name,
      `${what} changed the transcript: expected ${JSON.stringify(expected).slice(0, 300)}, got ${JSON.stringify(actual).slice(0, 300)}`,
    );
  }
}

/**
 * Reads the transcript words out of the Edit pane, without the generated
 * marker text (the screen-reader "(generated)" suffix is not part of the word).
 */
export async function transcriptWords(page) {
  return page.locator(".transcript__word").evaluateAll((nodes) =>
    nodes.map((node) => ({
      id: node.getAttribute("data-word-id"),
      text: (node.textContent ?? "").replace(/\s*\(generated\)\s*$/, ""),
      generated: node.hasAttribute("data-generated"),
      removed: node.getAttribute("data-removed") === "true",
    })),
  );
}

/**
 * Reduces a sequence view to everything Undo must restore exactly: the items
 * (ids, ranges, punch-in markers), the paragraph breaks, the sequence and
 * source identity, the transcript version, and every projected word with its
 * timing, state, origin and paragraph marker. Only the revision number and
 * the Undo/Redo availability may change.
 */
export function sequenceSnapshot(view) {
  const rest = { ...view };
  delete rest.revision;
  delete rest.undo;
  delete rest.redo;
  // The history list is derived from the log, so Undo and Redo change it.
  delete rest.history;
  return rest;
}

export function assertSameSequence(name, actual, expected, what) {
  const a = JSON.stringify(sequenceSnapshot(actual));
  const b = JSON.stringify(sequenceSnapshot(expected));
  if (a !== b) {
    fail(name, `${what} changed the sequence: expected ${b.slice(0, 500)}, got ${a.slice(0, 500)}`);
  }
}

/**
 * The expected frame count of a plain (non-storyboard) export: the compiled
 * timeline has no frame splits, so the total is the microsecond-exact
 * duration rounded at the export frame rate, exactly like frameBoundaries.
 */
export function expectedPlainFrames(items, fps) {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error(`expectedPlainFrames needs a positive fps, got ${fps}`);
  }
  const MICROSECONDS = 1_000_000;
  let totalUs = 0;
  for (const item of items) {
    if (item.kind === "gap") {
      totalUs += Math.round(item.seconds * MICROSECONDS);
    } else if (item.kind === "clip" || item.kind === "generated") {
      totalUs += Math.round((item.outSeconds - item.inSeconds) * MICROSECONDS);
    }
  }
  return Math.round((totalUs * fps) / MICROSECONDS);
}

/**
 * Asserts a cached rerun needs no payment: `state: "all-cached"`, a nonempty
 * parts list with every part cached and every ready asset id kept, an exact
 * zero price, and no quote id to confirm. Returns the number of cached parts.
 */
export function cachedRerunCheck(name, quote) {
  if (quote.state !== "all-cached") {
    fail(name, `the cached rerun quote should be all-cached, got ${quote.state}`);
  }
  const parts = quote.parts ?? [];
  if (parts.length === 0) {
    fail(name, "the cached rerun quote should name its cached parts");
  }
  const missing = parts.filter((part) => !part.cached);
  if (missing.length > 0) {
    fail(name, `the cached rerun quote should miss no parts, got ${missing.length} missing`);
  }
  const withoutAsset = parts.filter((part) => !part.assetId);
  if (withoutAsset.length > 0) {
    fail(
      name,
      `the cached rerun should keep every ready asset id, got ${withoutAsset.length} parts without one`,
    );
  }
  if (quote.priceCents !== 0) {
    fail(name, `the cached rerun must be free, got ${JSON.stringify(quote.priceCents)} cents`);
  }
  if (quote.quoteId !== null && quote.quoteId !== undefined) {
    fail(name, "the cached rerun must offer no quote to confirm");
  }
  return parts.length;
}

/**
 * Reads the persisted speech requests for a project (`project.db`, read-only,
 * no product change): one row per part with its status, ready asset id and
 * duration. This is the first job's actual result, independent of any quote.
 */
export function readSpeechRequests(root) {
  const db = path.join(root, "project.db");
  if (!existsSync(db)) {
    fail("walkthrough", `no project database at ${db}`);
  }
  const script = [
    "import json, sqlite3, sys",
    "connection = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)",
    "rows = connection.execute(",
    "  'SELECT request_key, status, asset_id, duration_seconds, error_code, error_message FROM speech_requests',",
    ").fetchall()",
    "connection.close()",
    "print(json.dumps([{'requestKey': row[0], 'status': row[1], 'assetId': row[2], 'durationSeconds': row[3], 'errorCode': row[4], 'errorMessage': row[5]} for row in rows]))",
  ].join("\n");
  const done = spawnSync("python3", ["-c", script, db], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  requireSpawnSuccess("walkthrough", done, `speech request read for ${root}`);
  let parsed;
  try {
    parsed = JSON.parse(String(done.stdout ?? "").trim());
  } catch {
    fail("walkthrough", `cannot parse the speech requests for ${root}`);
  }
  if (!Array.isArray(parsed)) {
    fail("walkthrough", `the speech requests for ${root} hold no rows`);
  }
  return parsed;
}

/**
 * Maps the first quote's ordered keys to the first job's persisted results.
 * A missing speech row fails here; null asset ids or durations pass through
 * for assertRerunKeepsReadyParts to judge once the job should be done.
 */
export function firstJobResults(name, rows, firstParts) {
  return (firstParts ?? []).map((part) => {
    const row = (rows ?? []).find((entry) => entry.requestKey === part.requestKey);
    if (row === undefined) {
      fail(name, `the first job recorded no speech request for ${part.requestKey}`);
    }
    return {
      requestKey: part.requestKey,
      assetId: row.assetId ?? null,
      durationSeconds: row.durationSeconds ?? null,
    };
  });
}

/**
 * Asserts an all-cached rerun keeps the first job's actual results: every
 * expected part names a ready asset id and duration (nulls fail here — the
 * first job finished), and the rerun keeps the same ordered keys, the same
 * asset id for every key, the same duration, and a zero price.
 */
export function assertRerunKeepsReadyParts(name, expected, rerunQuote) {
  const beforeKeys = (expected ?? []).map((part) => part.requestKey);
  const afterParts = rerunQuote.parts ?? [];
  // Compare the response's own key list first: a duplicate entry must fail,
  // not collapse into the lookup object.
  const afterKeys = afterParts.map((part) => part.requestKey);
  const afterByKey = Object.fromEntries(afterParts.map((part) => [part.requestKey, part]));
  if (JSON.stringify(afterKeys) !== JSON.stringify(beforeKeys)) {
    fail(
      name,
      `the cached rerun must keep the same ordered part keys, got ${JSON.stringify(afterKeys)}`,
    );
  }
  if (rerunQuote.priceCents !== 0) {
    fail(name, `the cached rerun must be free, got ${rerunQuote.priceCents} cents`);
  }
  for (const part of expected ?? []) {
    if (typeof part.assetId !== "string" || part.assetId === "") {
      fail(name, `the first job recorded no ready asset id for ${part.requestKey}`);
    }
    if (typeof part.durationSeconds !== "number" || !Number.isFinite(part.durationSeconds)) {
      fail(name, `the first job recorded no ready duration for ${part.requestKey}`);
    }
    if (afterByKey[part.requestKey]?.assetId !== part.assetId) {
      fail(name, `the cached rerun must keep the ready asset id for ${part.requestKey}`);
    }
    if (afterByKey[part.requestKey]?.durationSeconds !== part.durationSeconds) {
      fail(
        name,
        `the cached rerun must keep the ready duration for ${part.requestKey}, got ${JSON.stringify(afterByKey[part.requestKey]?.durationSeconds)}`,
      );
    }
  }
  return afterKeys.length;
}

/**
 * Asserts an all-cached rerun keeps the ordered part keys, ready asset ids and
 * durations of the build it follows. The rerun must name the same keys in the
 * same order, keep every known asset id and duration, and charge no price.
 * Parts without a recorded asset or duration are skipped: use
 * assertRerunKeepsReadyParts once the first job's results are known.
 */
export function assertRerunKeepsAssets(name, beforeParts, rerunQuote) {
  const beforeKeys = (beforeParts ?? []).map((part) => part.requestKey);
  const afterParts = rerunQuote.parts ?? [];
  // Compare the response's own key list first: a duplicate entry must fail,
  // not collapse into the lookup object.
  const afterKeys = afterParts.map((part) => part.requestKey);
  const afterByKey = Object.fromEntries(afterParts.map((part) => [part.requestKey, part]));
  if (JSON.stringify(afterKeys) !== JSON.stringify(beforeKeys)) {
    fail(
      name,
      `the cached rerun must keep the same ordered part keys, got ${JSON.stringify(afterKeys)}`,
    );
  }
  if (rerunQuote.priceCents !== 0) {
    fail(name, `the cached rerun must be free, got ${rerunQuote.priceCents} cents`);
  }
  for (const part of beforeParts ?? []) {
    const after = afterByKey[part.requestKey];
    if (part.assetId) {
      if (after?.assetId !== part.assetId) {
        fail(name, `the cached rerun must keep the ready asset id for ${part.requestKey}`);
      }
    }
    if (part.durationSeconds !== undefined && part.durationSeconds !== null) {
      if (after?.durationSeconds !== part.durationSeconds) {
        fail(
          name,
          `the cached rerun must keep the ready duration for ${part.requestKey}, got ${JSON.stringify(after?.durationSeconds)}`,
        );
      }
    }
  }
  return afterKeys.length;
}

/**
 * Asserts the quoted beats still speak the whole script: every script line
 * appears in the joined beat texts. The resumed preview is only complete when
 * both beats survive the failure and the retry.
 */
export function assertBeatsCoverScript(name, beats, script) {
  const text = (beats ?? []).map((beat) => beat.text ?? "").join("\n");
  const lines = String(script ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (!text.includes(line)) {
      fail(
        name,
        `the finished preview transcript must contain ${JSON.stringify(line)}, got ${JSON.stringify(text).slice(0, 200)}`,
      );
    }
  }
  return lines.length;
}

/**
 * Runs the verify.sh mechanics check and classifies the result.
 * Silent fake audio can never report -16 LUFS, so the loudness check is
 * recorded as not applicable (with the reason); every other check must pass.
 * Black/freeze findings come back as review notes: the journey's text cards
 * are intentional stills.
 */
export function runVerifySh(verifySh, mp4, expectedFrames) {
  try {
    const raw = execFileSync(verifySh, ["--json", mp4, String(expectedFrames)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exitCode: 0, report: JSON.parse(raw) };
  } catch (error) {
    const out = typeof error.stdout === "string" ? error.stdout : String(error.stdout ?? "");
    let report = null;
    try {
      report = JSON.parse(out);
    } catch {
      // verify.sh prints plain text when it fails before the report.
    }
    return {
      exitCode: typeof error.status === "number" ? error.status : 2,
      report,
      rawError: out.slice(0, 500),
    };
  }
}

/**
 * Checks a verify.sh report end to end. Loudness is reported but never judged
 * here: each journey asserts its own loudness rule (silent previews waive it
 * with a reason; punch-ins check the matched segment against the retained
 * mix). Black and freeze intervals must each lie inside an intentional still;
 * adjacent stills merge, and STILL_EDGE_SECONDS absorbs detector rounding.
 */
export const STILL_EDGE_SECONDS = 0.05;

/** Merges touching or overlapping [from, until] spans, in time order. */
export function mergeStillSpans(spans) {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [from, until] of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && from <= last[1] + STILL_EDGE_SECONDS) {
      last[1] = Math.max(last[1], until);
    } else {
      merged.push([from, until]);
    }
  }
  return merged;
}

export function checkVerify(name, mp4, expectedFrames, verify, { stillSpans = [] } = {}) {
  const { report, rawError } = verify;
  const lines = [];
  if (report === null || report === undefined) {
    fail(name, `verify.sh produced no report: ${rawError ?? "(no output)"}`);
  }
  lines.push(
    `${name}: verify frames=${report.frames?.actual} expected=${expectedFrames} ` +
      `video=${report.video?.codec ?? "?"} audio=${report.audio?.codec ?? "?"}${report.audio?.stereo ? " stereo" : ""} ` +
      `sampleRate=${report.audio?.sampleRate ?? "?"} duration=${report.durationSeconds}s`,
  );
  if (!report.frames?.ok) {
    fail(name, `verify.sh frame mismatch: ${JSON.stringify(report.frames)}`);
  }
  if (report.frames?.actual !== expectedFrames || report.frames?.expected !== expectedFrames) {
    fail(
      name,
      `verify.sh must report ${expectedFrames} frames, got actual=${JSON.stringify(report.frames?.actual)} expected=${JSON.stringify(report.frames?.expected)}`,
    );
  }
  if (!report.video?.codec || !report.audio?.present || report.audio?.stereo !== true) {
    fail(
      name,
      `verify.sh stream check failed: ${JSON.stringify({ video: report.video, audio: report.audio })}`,
    );
  }
  if (report.audio?.sampleRate !== 48000) {
    fail(name, `verify.sh must see 48 kHz audio, got ${JSON.stringify(report.audio?.sampleRate)}`);
  }
  if (!report.stuckAudio?.ok) {
    fail(name, `verify.sh stuck-audio check failed: ${JSON.stringify(report.stuckAudio)}`);
  }
  const merged = mergeStillSpans(stillSpans);
  for (const kind of ["black", "freeze"]) {
    for (const interval of report[kind]?.intervals ?? []) {
      const span = merged.find(
        ([from, until]) =>
          interval.start >= from - STILL_EDGE_SECONDS && interval.end <= until + STILL_EDGE_SECONDS,
      );
      if (span === undefined) {
        fail(
          name,
          `verify.sh ${kind} interval ${interval.start}-${interval.end}s is outside every intentional still span`,
        );
      }
      lines.push(
        `voice still: ${kind} ${interval.start}-${interval.end}s lies inside planned still ${span[0]}-${span[1]}s`,
      );
    }
  }
  // Only the loudness entries are set aside; each journey judges loudness itself.
  const failures = (report.failures ?? []).filter(
    (entry) => !String(entry).toLowerCase().includes("loudness"),
  );
  if (failures.length > 0) {
    fail(name, `verify.sh failed: ${failures.join("; ")}`);
  }
  return { ok: true, lines };
}

/** A filesystem-safe stem for per-journey stills. */
export function slug(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Counts the uncached parts of a preview quote. */
export function uncachedCount(quote) {
  return (quote.parts ?? []).filter((part) => !part.cached).length;
}

/**
 * The intentional still spans of a preview plan: the PREVIEW card first, then
 * every brand card.
 */
export function previewStillSpans(output) {
  return (output.steps ?? [])
    .filter((step) => step.kind === "preview-card" || step.kind === "brand")
    .map((step) => [step.startSeconds, step.endSeconds]);
}

/**
 * A timestamp inside the plan step right after the PREVIEW card, for the
 * card-vs-after comparison frame.
 */
export function previewAfterCardAt(output) {
  const next = (output.steps ?? [])[1];
  if (
    next === undefined ||
    !Number.isFinite(next.startSeconds) ||
    !Number.isFinite(next.endSeconds)
  ) {
    fail("walkthrough", "the preview plan has nothing after the PREVIEW card");
  }
  return (next.startSeconds + next.endSeconds) / 2;
}

/**
 * The export-time span of the single generated item: cumulative whole seconds
 * of the items before it, plus its own duration. Removed ranges play nothing.
 */
export function generatedExportSpan(items) {
  let start = 0;
  for (const item of items) {
    if (item.kind === "generated") {
      return [start, start + (item.outSeconds - item.inSeconds)];
    }
    if (item.kind === "gap") {
      start += item.seconds;
    } else if (item.kind !== "removed") {
      start += item.outSeconds - item.inSeconds;
    }
  }
  fail("walkthrough", "the punch-in export has no generated item span");
}

/**
 * Picks a retained-source window for the loudness probe: the first clip with
 * at least 0.6 s of audio that lies fully outside the generated span,
 * preferring material before it. Fails loudly when there is none, instead of
 * measuring the wrong audio.
 */
export function sourceProbeWindow(items, genStart, genEnd) {
  const clips = [];
  let cursor = 0;
  for (const item of items) {
    let span = null;
    if (item.kind === "clip") {
      span = [cursor, cursor + (item.outSeconds - item.inSeconds)];
      cursor = span[1];
    } else if (item.kind === "generated") {
      cursor += item.outSeconds - item.inSeconds;
    } else if (item.kind === "gap") {
      cursor += item.seconds;
    }
    if (item.kind === "clip" && span !== null && span[1] - span[0] >= 0.6) {
      clips.push(span);
    }
  }
  const before = clips.filter(([, end]) => end <= genStart + 1e-6).pop();
  const after = clips.find(([start]) => start >= genEnd - 1e-6);
  const chosen = before ?? after;
  if (chosen === undefined) {
    fail("walkthrough", "the punch-in export has no 0.6 s retained clip to probe");
  }
  return [chosen[0] + 0.05, chosen[0] + 0.45];
}

/** A matched clip is silence, so its generated span must stay at the silent floor. */
export const SILENT_FLOOR_DB = -70;
/** Retained source audio must read clearly above silence. */
export const SOURCE_FLOOR_DB = -60;
/** Two pictures below this PSNR difference count as different pictures. */
export const COVER_PSNR_DB = 40;

/**
 * Silent preview exports carry digital silence by design, so no LUFS target
 * applies. Asserts the measured loudness is unavailable or far below any real
 * mix (below -40 LUFS) and records why the -16 LUFS check is not applicable.
 */
export function checkSilentPreview(name, report) {
  const value = report?.loudness?.integratedLufs;
  if (value !== null && value !== undefined && !(typeof value === "number" && value < -40)) {
    fail(name, `expected silent fake audio, got loudness ${value} LUFS`);
  }
  return `${name}: verify loudness N/A (silent fake preview, measured ${value ?? "unmeasurable"} LUFS; no -16 LUFS target applies)`;
}

/** Parses ffmpeg volumedetect output to a mean dB value, -Infinity, or null. */
export function parseVolumeDb(text) {
  const match = /mean_volume:\s*(-?inf(?:inity)?|-?\d+(?:\.\d+)?)\s*dB/i.exec(text ?? "");
  if (match === null) return null;
  if (/^-inf/i.test(match[1])) return -Infinity;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/** Refuses to parse a measurement from a failed ffmpeg run. */
export function requireSpawnSuccess(name, done, what) {
  if (done.error !== undefined && done.error !== null) {
    fail(name, `${what} did not run: ${done.error.message ?? done.error}`);
  }
  if (done.signal !== undefined && done.signal !== null) {
    fail(name, `${what} was killed by signal ${done.signal}`);
  }
  if (done.status !== 0) {
    fail(name, `${what} exited with status ${done.status}`);
  }
}

/** Runs ffmpeg volumedetect over one slice and returns the log text. */
export function runVolumedetect(mp4, startSeconds, durationSeconds) {
  const done = spawnSync(
    "ffmpeg",
    [
      "-v",
      "info",
      "-ss",
      String(startSeconds),
      "-t",
      String(durationSeconds),
      "-i",
      mp4,
      "-af",
      "volumedetect",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  requireSpawnSuccess("walkthrough", done, `volumedetect on ${mp4}`);
  return `${done.stdout ?? ""}\n${done.stderr ?? ""}`;
}

/**
 * Checks punch-in loudness the D13 way: the retained mix outside the
 * generated span must be present, and the matched span must stay silent
 * instead of carrying programme loudness.
 */
export function checkPunchInLoudness(name, outsideDb, insideDb) {
  if (!(
    typeof outsideDb === "number" &&
    Number.isFinite(outsideDb) &&
    outsideDb > SOURCE_FLOOR_DB
  )) {
    fail(
      name,
      `the retained source mix outside the generated span must read above ${SOURCE_FLOOR_DB} dB, got ${outsideDb}`,
    );
  }
  if (!(insideDb === -Infinity || (typeof insideDb === "number" && insideDb <= SILENT_FLOOR_DB))) {
    fail(
      name,
      `the generated span must stay at the silent matched level (at or below ${SILENT_FLOOR_DB} dB), got ${insideDb}`,
    );
  }
  return `${name}: loudness outside the generated span is ${outsideDb} dB (retained source mix), inside is ${insideDb} dB (silent matched clip, no programme -16 LUFS target)`;
}

/** Extracts one still frame at the given output time. */
export function extractFrame(mp4, seconds, outPath) {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-ss",
      String(seconds),
      "-i",
      mp4,
      "-frames:v",
      "1",
      "-vf",
      "scale=320:180",
      outPath,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return outPath;
}

/**
 * Compares two same-size stills with the psnr filter. Returns the average
 * PSNR in dB, or Infinity for identical pictures.
 */
export function compareFramesPsnr(first, second) {
  const done = spawnSync(
    "ffmpeg",
    ["-v", "info", "-i", first, "-i", second, "-lavfi", "psnr", "-f", "null", "-"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  requireSpawnSuccess("walkthrough", done, `psnr between ${first} and ${second}`);
  const out = `${done.stdout ?? ""}\n${done.stderr ?? ""}`;
  const match = /average:\s*(-?inf(?:inity)?|[0-9.]+)/i.exec(out);
  if (match === null) {
    fail("walkthrough", `could not read a psnr value from: ${out.slice(0, 200)}`);
  }
  if (/^inf/i.test(match[1])) return Infinity;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) {
    fail("walkthrough", `could not read a psnr value from: ${out.slice(0, 200)}`);
  }
  return value;
}

/**
 * Asserts the rendered cover differs from the source picture: a text card is
 * not the recorded frame. An identical picture (infinite PSNR) or anything at
 * or above the threshold fails.
 */
export function assertCoverDiffers(name, psnrDb, what = "text card") {
  if (!Number.isFinite(psnrDb) || psnrDb >= COVER_PSNR_DB) {
    fail(
      name,
      `the rendered cover must differ from the source frame (${what} expected, psnr ${psnrDb} dB)`,
    );
  }
  return `${name}: rendered cover differs from the source frame (psnr ${psnrDb.toFixed(1)} dB)`;
}

/**
 * An exported frame proves the expected card only above this PSNR. Measured
 * on the H.264 export (2026-12-04): the expected card scores 25.6-28.4 dB; a
 * wrong-text card, a blank frame and the picture after the card score
 * 12.8-17.6 dB. 22 dB keeps at least 3.6 dB of margin on each side.
 */
export const MATCH_PSNR_DB = 22;
/** The correct reference must beat the wrong-text reference by this margin. */
export const CLOSER_MARGIN_DB = 5;
/** The export retained mix must track the source window within this tolerance. */
export const RETAINED_TOLERANCE_DB = 1.5;

/**
 * Asserts an exported frame is the expected picture: the PSNR against the
 * independently rendered reference must reach the match threshold. A blank
 * frame or a wrong card scores far below it.
 */
export function assertFrameMatchesReference(name, psnrDb, what, thresholdDb = MATCH_PSNR_DB) {
  if (!(typeof psnrDb === "number" && psnrDb >= thresholdDb)) {
    fail(
      name,
      `the export must show the expected ${what} (psnr ${psnrDb} dB below ${thresholdDb} dB)`,
    );
  }
  return `${name}: export shows the expected ${what} (psnr ${psnrDb.toFixed(1)} dB, threshold ${thresholdDb} dB)`;
}

/**
 * Asserts the export frame is clearly the correct card and not the wrong one:
 * the correct reference must outscore the wrong-text reference by the margin.
 */
export function assertFrameCloserToCorrect(
  name,
  { correctDb, wrongDb, what, marginDb = CLOSER_MARGIN_DB },
) {
  if (
    !(typeof correctDb === "number" && typeof wrongDb === "number") ||
    !(correctDb - wrongDb >= marginDb)
  ) {
    fail(
      name,
      `the export must be clearly closer to the correct ${what} than to the wrong-text card (correct ${correctDb} dB, wrong ${wrongDb} dB, margin ${marginDb} dB)`,
    );
  }
  return `${name}: export matches the correct ${what} over the wrong-text card (correct ${correctDb.toFixed(1)} dB, wrong ${wrongDb.toFixed(1)} dB)`;
}

/**
 * Asserts an exported frame is not the reference picture: the PSNR must stay
 * below the match threshold. The frame after the PREVIEW boundary and a black
 * frame both fail the match this way.
 */
export function assertFrameDiffersFromReference(name, psnrDb, what, thresholdDb = MATCH_PSNR_DB) {
  if (typeof psnrDb === "number" && Number.isFinite(psnrDb) && psnrDb < thresholdDb) {
    return `${name}: export is not the ${what} (psnr ${psnrDb.toFixed(1)} dB, threshold ${thresholdDb} dB)`;
  }
  fail(
    name,
    `the export must not show the ${what} (psnr ${psnrDb} dB at or above ${thresholdDb} dB)`,
  );
}

/** Extracts one frame by frame number, so card-boundary checks are exact. */
export function extractFrameAt(mp4, frameNumber, outPath) {
  if (!Number.isInteger(frameNumber) || frameNumber < 0) {
    fail("walkthrough", `cannot extract frame ${frameNumber} from ${mp4}`);
  }
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-i",
      mp4,
      "-vf",
      `select='eq(n\\,${frameNumber})'`,
      "-frames:v",
      "1",
      outPath,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return outPath;
}

/** Writes a black still for the must-not-be-blank check. */
export function writeBlackFrame(outPath, width = 320, height = 180) {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${width}x${height}:d=0.1`,
      "-frames:v",
      "1",
      outPath,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return outPath;
}

/**
 * Renders one title still through the product's own slide renderer
 * (`tools/remotion/render.mjs`, the same child process the server uses), so
 * the expected card picture is independent of the export under test. The
 * title animates in, so the frame must be a settled one at the same
 * card-relative time as the export probe (frame 0 is blank). The still
 * flattens onto black like the export composite before it returns.
 */
export function renderTitleStill({
  title,
  outDir,
  width = 1280,
  height = 720,
  fps = 30,
  durationSeconds = 2,
  frame = 30,
}) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const renderer =
    process.env.VERBAL_REMOTION_RENDERER && process.env.VERBAL_REMOTION_RENDERER !== ""
      ? path.resolve(process.env.VERBAL_REMOTION_RENDERER)
      : path.join(root, "tools", "remotion", "render.mjs");
  if (!existsSync(renderer)) {
    fail("walkthrough", `the slide renderer is missing at ${renderer}`);
  }
  const request = {
    template: "title",
    props: { title },
    durationSeconds,
    fps,
    width,
    height,
    outputDirectory: outDir,
    mode: "still",
    frame,
  };
  if (
    !Number.isInteger(frame) ||
    frame < 0 ||
    frame >= Math.max(1, Math.round(durationSeconds * fps))
  ) {
    fail("walkthrough", `the reference title frame ${frame} is outside the rendered scene`);
  }
  try {
    execFileSync("node", [renderer], {
      input: JSON.stringify(request),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: rendererEnvironment(),
    });
  } catch (error) {
    fail("walkthrough", `the reference title render failed: ${error.message ?? error}`);
  }
  const still = path.join(outDir, "still.png");
  if (!existsSync(still)) {
    fail("walkthrough", `the reference title render wrote no still at ${still}`);
  }
  // The title template stays transparent for keying; the export composites it
  // over black (the composite pad colour), so the reference flattens onto
  // black at its native size before any comparison.
  const flat = path.join(outDir, "still-flat.png");
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=black:s=${width}x${height}`,
      "-i",
      still,
      "-filter_complex",
      "[0][1]overlay=0:0,format=rgb24",
      "-frames:v",
      "1",
      flat,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return flat;
}

/**
 * Maps a source-time window into a plain (pre-punch) export timeline: the
 * window must lie inside one retained clip, whose in/out seconds index the
 * source. The plain export runs the same chain as the punch-in export, so
 * the retained comparison cancels the chain instead of the source file.
 */
export function plainExportTime(items, sourceStart, duration) {
  let cursor = 0;
  for (const item of items) {
    if (item.kind === "clip") {
      const span = [cursor, cursor + (item.outSeconds - item.inSeconds)];
      if (
        sourceStart >= item.inSeconds - 1e-6 &&
        sourceStart + duration <= item.outSeconds + 1e-6
      ) {
        return { start: span[0] + (sourceStart - item.inSeconds), duration };
      }
      cursor = span[1];
    } else if (item.kind === "generated") {
      cursor += item.outSeconds - item.inSeconds;
    } else if (item.kind === "gap") {
      cursor += item.seconds;
    }
  }
  fail("walkthrough", `the source window ${sourceStart}+${duration}s is in no plain-export clip`);
}

/**
 * Maps an export-time probe window back to the source media time: the window
 * must lie inside one retained clip, whose in/out seconds index the source.
 */
export function retainedSourceWindow(items, probeStart, probeEnd) {
  let cursor = 0;
  for (const item of items) {
    let span = null;
    if (item.kind === "clip") {
      span = [cursor, cursor + (item.outSeconds - item.inSeconds)];
      cursor = span[1];
    } else if (item.kind === "generated") {
      cursor += item.outSeconds - item.inSeconds;
    } else if (item.kind === "gap") {
      cursor += item.seconds;
    }
    if (
      item.kind === "clip" &&
      span !== null &&
      probeStart >= span[0] - 1e-6 &&
      probeEnd <= span[1] + 1e-6
    ) {
      return {
        sourceStart: item.inSeconds + (probeStart - span[0]),
        duration: probeEnd - probeStart,
      };
    }
  }
  fail(
    "walkthrough",
    `the retained probe ${probeStart}-${probeEnd}s is not inside one retained clip`,
  );
}

/**
 * Checks the retained mix against the same window in the plain pre-punch
 * export: the export level must track the plain-export level within the
 * tolerance, not merely stay audible. Both files run the same chain, so the
 * comparison cancels the chain instead of judging absolute loudness.
 */
export function checkRetainedLevel(
  name,
  { exportDb, sourceDb, toleranceDb = RETAINED_TOLERANCE_DB },
) {
  if (
    !(typeof exportDb === "number" && Number.isFinite(exportDb)) ||
    !(typeof sourceDb === "number" && Number.isFinite(sourceDb))
  ) {
    fail(
      name,
      `the retained comparison needs two finite levels, got export ${exportDb} dB and source ${sourceDb} dB`,
    );
  }
  if (Math.abs(exportDb - sourceDb) > toleranceDb) {
    fail(
      name,
      `the export retained mix must track the plain-export window within ${toleranceDb} dB, got export ${exportDb} dB and plain ${sourceDb} dB`,
    );
  }
  return `${name}: retained mix tracks the plain-export window (export ${exportDb} dB, plain ${sourceDb} dB, tolerance ${toleranceDb} dB)`;
}

/**
 * Reads the published synthetic transcript for a preview pointer from the
 * project files (`project.db`, no product change): the words of the latest
 * transcript row for the pointer source, with the row version.
 */
export function readPublishedTranscriptWords(root, sourceId) {
  const db = path.join(root, "project.db");
  if (!existsSync(db)) {
    fail("walkthrough", `no project database at ${db}`);
  }
  const script = [
    "import json, sqlite3, sys",
    "connection = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)",
    "row = connection.execute(",
    "  'SELECT version, words_json FROM transcripts WHERE source_id = ? ORDER BY version DESC LIMIT 1',",
    "  (sys.argv[2],),",
    ").fetchone()",
    "connection.close()",
    "if row is None:",
    "  raise SystemExit('NO_TRANSCRIPT')",
    "words = [str(item.get('text', '')) for item in json.loads(row[1])]",
    "print(json.dumps({'version': row[0], 'words': words}))",
  ].join("\n");
  const done = spawnSync("python3", ["-c", script, db, sourceId], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  requireSpawnSuccess("walkthrough", done, `transcript read for ${sourceId}`);
  let parsed;
  try {
    parsed = JSON.parse(String(done.stdout ?? "").trim());
  } catch {
    fail("walkthrough", `cannot parse the published transcript for ${sourceId}`);
  }
  if (!Array.isArray(parsed.words)) {
    fail("walkthrough", `the published transcript for ${sourceId} holds no words`);
  }
  return parsed;
}

function normalizeTranscriptToken(token) {
  return String(token ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function normalizeTranscriptEntries(entries) {
  return (entries ?? [])
    .flatMap((entry) => String(entry ?? "").split(/\s+/))
    .map(normalizeTranscriptToken)
    .filter(Boolean);
}

/**
 * Requires transcript words to hold every script beat in order, compared as
 * an exact token sequence: the expected beat tokens must appear contiguously
 * with element-wise equality. Combining marks survive normalization, so a
 * changed Thai vowel or tone mark fails, and a partial token can no longer
 * match inside a longer word. A build that drops a beat while keeping the
 * pointer fails here.
 */
export function assertTranscriptCoversBeats(name, words, lines) {
  const published = normalizeTranscriptEntries(Array.isArray(words) ? words : [words]);
  const expected = normalizeTranscriptEntries(lines);
  if (expected.length === 0) {
    fail(name, "the expected beats hold no words to compare");
  }
  const run = expected.join(" ");
  const found = published.some((_, start) => {
    if (start + expected.length > published.length) return false;
    for (let index = 0; index < expected.length; index += 1) {
      if (published[start + index] !== expected[index]) return false;
    }
    return true;
  });
  if (!found) {
    fail(
      name,
      `the published transcript must hold ${JSON.stringify(run)}, got ${JSON.stringify(published.join(" ").slice(0, 200))}`,
    );
  }
  return `${name}: published transcript holds ${(lines ?? []).length} beats in order`;
}

/**
 * Parses the missing speech request key out of a speech-not-ready refusal,
 * for the 202 job-failure shape and the 409 immediate-refusal shape alike.
 * Fails when the refusal names no key.
 */
export function parseRefusedKey(name, text) {
  // Two product shapes: "keys are not ready: <key>" (the build refusal) and
  // "The speech request <key> is not ready." (the ready-parts lookup).
  const body = String(text ?? "");
  const key =
    /not ready: ([0-9a-f]+)/.exec(body)?.[1] ??
    /speech request ([0-9a-f]+) is not ready/.exec(body)?.[1] ??
    null;
  if (key === null) {
    fail(
      name,
      `the speech-not-ready refusal must name the missing key, got ${JSON.stringify(body.slice(0, 200))}`,
    );
  }
  return key;
}

/**
 * Requires the retry to miss exactly the refused key.
 */
export function assertRetryKey(name, failedKey, missingKey) {
  if (failedKey !== missingKey) {
    fail(name, `the retry must miss the refused key ${missingKey}, got ${failedKey}`);
  }
}

/**
 * Reads the successful part of a partially failed first job from the
 * persisted speech requests: exactly one of the first keys must be ready with
 * an asset id and duration. Returns that part before the second quote runs.
 */
export function persistedReadyPart(name, rows, firstKeys) {
  const ready = (rows ?? []).filter(
    (row) => firstKeys.includes(row.requestKey) && row.status === "ready",
  );
  if (ready.length !== 1) {
    fail(
      name,
      `the first job should leave exactly one ready part, got ${ready.length} of ${firstKeys.length}`,
    );
  }
  const part = ready[0];
  if (typeof part.assetId !== "string" || part.assetId === "") {
    fail(name, `the first job recorded no ready asset id for ${part.requestKey}`);
  }
  if (typeof part.durationSeconds !== "number" || !Number.isFinite(part.durationSeconds)) {
    fail(name, `the first job recorded no ready duration for ${part.requestKey}`);
  }
  return {
    requestKey: part.requestKey,
    assetId: part.assetId,
    durationSeconds: part.durationSeconds,
  };
}

/**
 * Runs the failed-beat resume journey against the walkthrough server: a fresh
 * project whose second beat trips the fake provider's fail-once switch, a
 * first confirm that must fail naming that beat, a second quote with exactly
 * one missing part, a second confirm that generates only the failed beat,
 * and a build that publishes the pointer.
 */
export async function runResumeJourney({
  base,
  name,
  root,
  projectName,
  language,
  voiceId,
  script,
  failBeatText,
}) {
  const log = (message) => console.log(`${name}: ${message}`);
  await mkdir(root, { recursive: true });
  async function raw(method, path, body) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  async function call(method, path, body) {
    const { status, body: data } = await raw(method, path, body);
    if (status < 200 || status >= 300) {
      fail(name, `${method} ${path} -> ${status} ${JSON.stringify(data).slice(0, 300)}`);
    }
    return data;
  }
  async function pollJob(jobId, terminal) {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const job = await call("GET", `/api/jobs/${jobId}`);
      if (job.status === terminal) return job;
      if (job.status === "failed" || job.status === "cancelled" || job.status === "done") {
        fail(
          name,
          `job ${jobId} ended as ${job.status} (${job.error ?? "no error"}), wanted ${terminal}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    fail(name, `job ${jobId} never reached ${terminal}`);
  }
  async function fetchJson(method, path, body) {
    return call(method, path, body);
  }
  await fetchJson("POST", "/api/projects", { root, name: projectName });
  await fetchJson("PATCH", "/api/projects", { root, language });
  await fetchJson("PUT", "/api/projects/voice", { root, voiceId, consent: true });
  const saved = await fetchJson("PUT", "/api/script", { root, script });

  const first = await fetchJson("POST", "/api/preview/quote", { root, language });
  const firstKeys = (first.parts ?? []).map((part) => part.requestKey);
  if ((first.parts ?? []).length !== 2 || uncachedCount(first) !== 2) {
    fail(
      name,
      `the first resume quote should miss both distinct beats, got ${uncachedCount(first)} missing of ${(first.parts ?? []).length}`,
    );
  }
  if (new Set(firstKeys).size !== firstKeys.length) {
    fail(name, "the first resume quote should name two distinct part keys");
  }
  const quotedBeats = first.beats ?? [];
  if (quotedBeats.length < 2) {
    fail(name, `the resume script needs two quoted beats, got ${quotedBeats.length}`);
  }
  const board = await fetchJson("GET", `/api/storyboard?root=${encodeURIComponent(root)}`);
  await fetchJson("PUT", "/api/storyboard", {
    root,
    expectedVersion: board.version,
    document: {
      schemaVersion: 2,
      scenes: quotedBeats.map((beat, index) => ({
        id: `r${index}`,
        anchor: {
          kind: "beats",
          scriptRevision: saved.scriptRevision,
          startBeatId: beat.beatId ?? beat.id,
          endBeatId: beat.beatId ?? beat.id,
        },
        visual: "talk",
        layer: "full-frame",
      })),
    },
  });
  const confirm1 = await fetchJson("POST", "/api/speech/confirm", {
    root,
    quoteId: first.quoteId,
    confirmationId: randomUUID(),
  });
  if (!confirm1.jobId) {
    fail(name, "the first resume confirm should start a job");
  }
  const failed = await pollJob(confirm1.jobId, "failed");
  if (!String(failed.error ?? "").includes(failBeatText)) {
    fail(
      name,
      `the failed job should name the failed beat ${JSON.stringify(failBeatText)}, got ${failed.error}`,
    );
  }
  log(`first confirm failed on the failing beat as planned: ${failed.error}`);

  const refusedBuild = await raw("POST", "/api/preview/build", {
    root,
    quoteId: first.quoteId,
    language,
    scriptRevision: first.scriptRevision,
    beats: first.beats,
  });
  let missingKey = null;
  if (refusedBuild.status === 202) {
    const refused = await pollJob(refusedBuild.body.jobId, "failed");
    if (!String(refused.error ?? "").includes("not ready")) {
      fail(name, `the incomplete build should refuse with speech-not-ready, got ${refused.error}`);
    }
    missingKey = parseRefusedKey(name, refused.error);
    log(`incomplete build refused as planned: ${refused.error}`);
  } else if (
    refusedBuild.status === 409 &&
    String(refusedBuild.body?.code ?? "") === "speech-not-ready"
  ) {
    missingKey = parseRefusedKey(name, refusedBuild.body?.error);
    log(`incomplete build refused as planned: ${JSON.stringify(refusedBuild.body)}`);
  } else {
    fail(
      name,
      `the incomplete build should refuse with speech-not-ready, got ${refusedBuild.status} ${JSON.stringify(refusedBuild.body)}`,
    );
  }

  // Read the first, partially failed job's persisted state before the second
  // quote: the ready beat keeps its asset id and duration from that job.
  const firstRows = readSpeechRequests(root);
  const ready = persistedReadyPart(name, firstRows, firstKeys);
  log(
    `first job kept one ready beat: ${ready.requestKey} asset ${ready.assetId} duration ${ready.durationSeconds}s`,
  );

  const second = await fetchJson("POST", "/api/preview/quote", { root, language });
  if (uncachedCount(second) !== 1) {
    fail(
      name,
      `the second resume quote should miss exactly the failed beat, got ${uncachedCount(second)} missing of ${second.parts.length}`,
    );
  }
  // The retry key binds to the first quote and to the refused build, and the
  // ready entry binds to the persisted first-job state read above.
  const failedKey = second.parts.find((part) => !part.cached).requestKey;
  const readyEntry = second.parts.find((part) => part.cached);
  if (!firstKeys.includes(failedKey)) {
    fail(name, `the retry must miss a key from the first quote, got ${failedKey}`);
  }
  assertRetryKey(name, failedKey, missingKey);
  if (!readyEntry || readyEntry.requestKey !== ready.requestKey) {
    fail(
      name,
      `the retry must keep the persisted ready key ${ready.requestKey}, got ${readyEntry?.requestKey}`,
    );
  }
  if (readyEntry.assetId !== ready.assetId) {
    fail(
      name,
      `the retry must keep the persisted ready asset id for ${ready.requestKey}, got ${readyEntry.assetId}`,
    );
  }
  if (readyEntry.durationSeconds !== ready.durationSeconds) {
    fail(
      name,
      `the retry must keep the persisted ready duration for ${ready.requestKey}, got ${JSON.stringify(readyEntry.durationSeconds)}`,
    );
  }
  log(
    `retry misses ${failedKey} and keeps the first job's ready asset ${readyEntry.assetId} duration ${readyEntry.durationSeconds}s`,
  );
  const confirm2 = await fetchJson("POST", "/api/speech/confirm", {
    root,
    quoteId: second.quoteId,
    confirmationId: randomUUID(),
  });
  if (JSON.stringify(confirm2.requestKeys ?? []) !== JSON.stringify([failedKey])) {
    fail(
      name,
      `the second confirm should name exactly the failed key, got ${JSON.stringify(confirm2.requestKeys)}`,
    );
  }
  const finished = await pollJob(confirm2.jobId, "done");
  const assets = finished.result?.assets ?? [];
  if (assets.length !== 1 || assets[0].requestKey !== failedKey) {
    fail(
      name,
      `the second confirm should produce exactly the failed beat asset, got ${JSON.stringify(assets)}`,
    );
  }
  const assetText = (assets[0].words ?? []).map((word) => word.text ?? "").join(" ");
  if (!assetText.includes(failBeatText)) {
    fail(
      name,
      `the regenerated asset should speak the failed beat ${JSON.stringify(failBeatText)}, got ${JSON.stringify(assetText)}`,
    );
  }
  log(`second confirm generated only the failed beat (${assets.length} asset)`);

  const build = await fetchJson("POST", "/api/preview/build", {
    root,
    quoteId: second.quoteId,
    language,
    scriptRevision: second.scriptRevision,
    beats: second.beats,
  });
  await pollJob(build.jobId, "done");
  const pointer = await fetchJson("GET", `/api/preview/pointer?root=${encodeURIComponent(root)}`);
  if (!pointer.sourceId) {
    fail(
      name,
      `the resumed build should publish a preview pointer, got ${JSON.stringify(pointer)}`,
    );
  }
  log(`resumed preview built and published for ${pointer.sourceId}`);

  const scriptLines = String(script ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const published = readPublishedTranscriptWords(root, pointer.sourceId);
  if (published.version !== pointer.transcriptVersion) {
    fail(
      name,
      `the published transcript should be version ${pointer.transcriptVersion}, got ${published.version}`,
    );
  }
  console.log(assertTranscriptCoversBeats(name, published.words, scriptLines));
  log(`published transcript holds both beats in order (${published.words.length} words)`);

  const third = await fetchJson("POST", "/api/preview/quote", { root, language });
  if (uncachedCount(third) !== 0 || (third.parts ?? []).length === 0) {
    fail(name, "the resumed rerun quote should be all-cached with a nonempty parts list");
  }
  assertRerunKeepsAssets(name, second.parts, third);
  if (
    typeof assets[0].durationSeconds !== "number" ||
    !Number.isFinite(assets[0].durationSeconds)
  ) {
    fail(name, "the regenerated asset has no duration to bind");
  }
  const thirdByKey = Object.fromEntries(third.parts.map((part) => [part.requestKey, part]));
  if (thirdByKey[failedKey]?.assetId !== assets[0].assetId) {
    fail(name, "the cached rerun must keep the regenerated asset id");
  }
  if (thirdByKey[failedKey]?.durationSeconds !== assets[0].durationSeconds) {
    fail(
      name,
      `the cached rerun must keep the regenerated duration, got ${JSON.stringify(thirdByKey[failedKey]?.durationSeconds)}`,
    );
  }
  if (thirdByKey[readyEntry.requestKey]?.assetId !== ready.assetId) {
    fail(name, "the cached rerun must keep the earlier ready asset id");
  }
  if (thirdByKey[readyEntry.requestKey]?.durationSeconds !== ready.durationSeconds) {
    fail(
      name,
      `the cached rerun must keep the earlier ready duration, got ${JSON.stringify(thirdByKey[readyEntry.requestKey]?.durationSeconds)}`,
    );
  }
  log(`cached rerun keeps the same keys and assets (${third.parts.length} parts, no price)`);
  const beatCount = assertBeatsCoverScript(name, second.beats, script);
  log(`retry quote echoes both beats (${beatCount} beats)`);
  const cachedBuild = await fetchJson("POST", "/api/preview/build", {
    root,
    quoteId: "all-cached",
    language,
    scriptRevision: third.scriptRevision,
    beats: third.beats,
  });
  await pollJob(cachedBuild.jobId, "done");
  const cachedPointer = await fetchJson(
    "GET",
    `/api/preview/pointer?root=${encodeURIComponent(root)}`,
  );
  if (!cachedPointer.sourceId) {
    fail(name, "the all-cached build should keep a published preview pointer");
  }
  log("all-cached build finished with no confirmation");
  const cachedPublished = readPublishedTranscriptWords(root, cachedPointer.sourceId);
  console.log(assertTranscriptCoversBeats(name, cachedPublished.words, scriptLines));
  log(`cached build transcript holds both beats in order (${cachedPublished.words.length} words)`);
  return {
    failedJobId: confirm1.jobId,
    secondJobId: confirm2.jobId,
    failedKey,
    readyAssetId: readyEntry.assetId,
    pointerSourceId: pointer.sourceId,
  };
}
