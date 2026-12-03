import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";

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
 * Checks the preview plan carries exactly one PREVIEW card: first, 2.0 s.
 * Returns the expected export frame count and the plan fps.
 */
export function previewCardCheck(name, output, expectedLabel = "PREVIEW — synthetic voice") {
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
  if (Math.abs(durationSeconds - 2) > 1e-6) {
    fail(name, `the PREVIEW card must run 2.0 s, got ${durationSeconds} s`);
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
 * parts list with every part cached and every ready asset id kept, no price,
 * and no quote id to confirm. Returns the number of cached parts.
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
  if (quote.priceCents !== undefined && quote.priceCents !== 0) {
    fail(name, `the cached rerun must be free, got ${quote.priceCents} cents`);
  }
  if (quote.quoteId !== null && quote.quoteId !== undefined) {
    fail(name, "the cached rerun must offer no quote to confirm");
  }
  return parts.length;
}

/**
 * Asserts an all-cached rerun keeps the ordered part keys and ready asset ids
 * of the build it follows. The rerun must name the same keys in the same
 * order, keep every asset id, and charge no price.
 */
export function assertRerunKeepsAssets(name, beforeParts, rerunQuote) {
  const beforeKeys = (beforeParts ?? []).map((part) => part.requestKey);
  const afterParts = rerunQuote.parts ?? [];
  const afterByKey = Object.fromEntries(afterParts.map((part) => [part.requestKey, part]));
  const afterKeys = Object.keys(afterByKey);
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
    if (!part.assetId) continue;
    if (afterByKey[part.requestKey]?.assetId !== part.assetId) {
      fail(name, `the cached rerun must keep the ready asset id for ${part.requestKey}`);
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
  if (refusedBuild.status === 202) {
    const refused = await pollJob(refusedBuild.body.jobId, "failed");
    if (!String(refused.error ?? "").includes("not ready")) {
      fail(name, `the incomplete build should refuse with speech-not-ready, got ${refused.error}`);
    }
    log(`incomplete build refused as planned: ${refused.error}`);
  } else if (
    refusedBuild.status === 409 &&
    String(refusedBuild.body?.code ?? "") === "speech-not-ready"
  ) {
    log(`incomplete build refused as planned: ${JSON.stringify(refusedBuild.body)}`);
  } else {
    fail(
      name,
      `the incomplete build should refuse with speech-not-ready, got ${refusedBuild.status} ${JSON.stringify(refusedBuild.body)}`,
    );
  }

  const second = await fetchJson("POST", "/api/preview/quote", { root, language });
  if (uncachedCount(second) !== 1) {
    fail(
      name,
      `the second resume quote should miss exactly the failed beat, got ${uncachedCount(second)} missing of ${second.parts.length}`,
    );
  }
  const failedKey = second.parts.find((part) => !part.cached).requestKey;
  const readyEntry = second.parts.find((part) => part.cached);
  if (!readyEntry?.assetId) {
    fail(name, "the earlier ready beat should keep a cached asset id");
  }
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

  const third = await fetchJson("POST", "/api/preview/quote", { root, language });
  if (uncachedCount(third) !== 0 || (third.parts ?? []).length === 0) {
    fail(name, "the resumed rerun quote should be all-cached with a nonempty parts list");
  }
  assertRerunKeepsAssets(name, second.parts, third);
  if (
    Object.fromEntries(third.parts.map((part) => [part.requestKey, part]))[failedKey]?.assetId !==
    assets[0].assetId
  ) {
    fail(name, "the cached rerun must keep the regenerated asset id");
  }
  if (
    Object.fromEntries(third.parts.map((part) => [part.requestKey, part]))[readyEntry.requestKey]
      ?.assetId !== readyEntry.assetId
  ) {
    fail(name, "the cached rerun must keep the earlier ready asset id");
  }
  log(`cached rerun keeps the same keys and assets (${third.parts.length} parts, no price)`);
  const beatCount = assertBeatsCoverScript(name, second.beats, script);
  log(`finished preview transcript contains both beats (${beatCount} beats)`);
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
  return {
    failedJobId: confirm1.jobId,
    secondJobId: confirm2.jobId,
    failedKey,
    readyAssetId: readyEntry.assetId,
    pointerSourceId: pointer.sourceId,
  };
}
