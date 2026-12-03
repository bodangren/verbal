import { execFileSync } from "node:child_process";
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
export function previewCardCheck(name, output) {
  const steps = assertPlanSteps(name, output);
  const cards = steps.filter((step) => step.kind === "preview-card");
  if (cards.length !== 1) {
    fail(name, `the preview plan must hold exactly one PREVIEW card, got ${cards.length}`);
  }
  if (steps[0].kind !== "preview-card") {
    fail(name, `the PREVIEW card must be the first plan step, got ${steps[0].kind}`);
  }
  const durationSeconds = steps[0].endSeconds - steps[0].startSeconds;
  if (Math.abs(durationSeconds - 2) > 1e-6) {
    fail(name, `the PREVIEW card must run 2.0 s, got ${durationSeconds} s`);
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
 * Compares two transcript word lists element-wise: same ids, same texts.
 * Removed words ride along with the same ids, so the comparison covers them.
 */
export function wordsEqual(actual, expected) {
  if (actual.length !== expected.length) return false;
  return actual.every(
    (word, index) => word.id === expected[index].id && word.text === expected[index].text,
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
 * Reduces a sequence view to the parts Undo must restore exactly: the items
 * (ids, ranges, punch-in markers) and the projected word keys and texts.
 */
export function sequenceSnapshot(view) {
  return {
    items: view.items,
    words: (view.projection ?? []).map((word) => [word.key ?? word.wordId, word.text]),
  };
}

export function assertSameSequence(name, actual, expected, what) {
  const a = JSON.stringify(sequenceSnapshot(actual));
  const b = JSON.stringify(sequenceSnapshot(expected));
  if (a !== b) {
    fail(name, `${what} changed the sequence: expected ${b.slice(0, 300)}, got ${a.slice(0, 300)}`);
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
 * Asserts a preview quote needs no payment: `state: "all-cached"`, every
 * part cached, and no quote id to confirm.
 */
export function cachedRerunCheck(name, quote) {
  if (quote.state !== "all-cached") {
    fail(name, `the cached rerun quote should be all-cached, got ${quote.state}`);
  }
  const missing = (quote.parts ?? []).filter((part) => !part.cached);
  if (missing.length > 0) {
    fail(name, `the cached rerun quote still misses ${missing.length} part(s)`);
  }
  if (quote.quoteId !== null && quote.quoteId !== undefined) {
    fail(name, "the cached rerun must offer no quote to confirm");
  }
  return quote.parts.length;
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

export function checkVerify(name, mp4, expectedFrames, verify) {
  const { report, rawError } = verify;
  if (report === null || report === undefined) {
    fail(name, `verify.sh produced no report: ${rawError ?? "(no output)"}`);
  }
  const lines = [];
  lines.push(
    `${name}: verify frames=${report.frames?.actual} expected=${expectedFrames} ` +
      `video=${report.video?.codec ?? "?"} audio=${report.audio?.codec ?? "?"}${report.audio?.stereo ? " stereo" : ""} ` +
      `duration=${report.durationSeconds}s`,
  );
  if (!report.frames?.ok) {
    fail(name, `verify.sh frame mismatch: ${JSON.stringify(report.frames)}`);
  }
  if (!report.video?.codec || !report.audio?.present || report.audio?.stereo !== true) {
    fail(name, `verify.sh stream check failed: ${JSON.stringify({ video: report.video, audio: report.audio })}`);
  }
  if (!report.stuckAudio?.ok) {
    fail(name, `verify.sh stuck-audio check failed: ${JSON.stringify(report.stuckAudio)}`);
  }
  const reviews = report.reviews ?? [];
  for (const review of reviews) {
    lines.push(`${name}: verify review (accepted): ${review}`);
  }
  // Silent fake speech has no measurable loudness: the export must carry the
  // matched silence unchanged (spec D13), so a -16 LUFS target cannot apply.
  const loudness = report.loudness ?? {};
  lines.push(
    `${name}: verify loudness not applicable (silent fake audio` +
      `${loudness.integratedLufs === null || loudness.integratedLufs === undefined ? ", unmeasurable" : `: ${loudness.integratedLufs} LUFS`}` +
      `, target ${loudness.targetLufs ?? "-16"} LUFS)`,
  );
  if (report.status === "fail" && !loudness.ok && (report.failures ?? []).every((f) => String(f).toLowerCase().includes("loudness") || String(f).toLowerCase().includes("unavailable"))) {
    lines.push(`${name}: verify fails only on loudness, recorded as N/A above`);
    return { ok: true, lines, loudnessNotApplicable: true };
  }
  if (report.status === "fail") {
    fail(name, `verify.sh failed: ${(report.failures ?? []).join("; ")}`);
  }
  return { ok: true, lines, loudnessNotApplicable: report.status !== "pass" };
}

/** Counts the uncached parts of a preview quote. */
export function uncachedCount(quote) {
  return (quote.parts ?? []).filter((part) => !part.cached).length;
}

/**
 * Runs the failed-beat resume journey against the walkthrough server: a fresh
 * project whose second beat trips the fake provider's fail-once switch, a
 * first confirm that must fail naming that beat, a second quote with exactly
 * one missing part, a second confirm that generates only the failed beat,
 * and a build that publishes the pointer.
 */
export async function runResumeJourney({ base, name, root, projectName, language, voiceId, script, failBeatText }) {
  const log = (message) => console.log(`${name}: ${message}`);
  await mkdir(root, { recursive: true });
  async function call(method, path, body) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw fail(
        name,
        `${method} ${path} -> ${response.status} ${JSON.stringify(data).slice(0, 300)}`,
      );
    }
    return data;
  }
  async function pollJob(jobId, terminal) {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const job = await call("GET", `/api/jobs/${jobId}`);
      if (job.status === terminal) return job;
      if (job.status === "failed" || job.status === "cancelled" || job.status === "done") {
        fail(name, `job ${jobId} ended as ${job.status} (${job.error ?? "no error"}), wanted ${terminal}`);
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
  if (uncachedCount(first) < 1) {
    fail(name, "the first resume quote should miss at least the failing beat");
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
    fail(name, `the failed job should name the failed beat ${JSON.stringify(failBeatText)}, got ${failed.error}`);
  }
  log(`first confirm failed on the failing beat as planned: ${failed.error}`);

  const second = await fetchJson("POST", "/api/preview/quote", { root, language });
  if (uncachedCount(second) !== 1) {
    fail(name, `the second resume quote should miss exactly the failed beat, got ${uncachedCount(second)} missing of ${second.parts.length}`);
  }
  const confirm2 = await fetchJson("POST", "/api/speech/confirm", {
    root,
    quoteId: second.quoteId,
    confirmationId: randomUUID(),
  });
  if (!confirm2.jobId || (confirm2.requestKeys ?? []).length !== 1) {
    fail(name, `the second confirm should generate exactly the failed beat, got ${JSON.stringify(confirm2.requestKeys)}`);
  }
  const finished = await pollJob(confirm2.jobId, "done");
  const assets = finished.result?.assets ?? [];
  if (assets.length !== 1) {
    fail(name, `the second confirm should produce exactly one asset, got ${assets.length}`);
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
    fail(name, `the resumed build should publish a preview pointer, got ${JSON.stringify(pointer)}`);
  }
  log(`resumed preview built and published for ${pointer.sourceId}`);
  return { failedJobId: confirm1.jobId, secondJobId: confirm2.jobId };
}
