/**
 * Pure evidence helpers for the real-engine walkthrough.
 *
 * They align the rendered fixture WAV to the actual recorded source audio with
 * an amplitude-envelope correlation over independent speech windows, then
 * prove that the planned attempt speech actually falls in the kept or removed
 * sequence material. No sequence item, chosen attempt or ASR word time is used
 * to find the alignment.
 */

/** RMS amplitude per frame, in frame units. */
export function rmsEnvelope(samples, frameSamples) {
  if (!(frameSamples > 0)) throw new Error("frameSamples must be positive");
  const frames = Math.floor(samples.length / frameSamples);
  const envelope = new Float64Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const start = frame * frameSamples;
    for (let index = 0; index < frameSamples; index += 1) {
      const value = samples[start + index];
      sum += value * value;
    }
    envelope[frame] = Math.sqrt(sum / frameSamples);
  }
  return envelope;
}

/** Contiguous frames above a fraction of the loudest frame, as speech regions. */
export function speechRegions(
  envelope,
  frameSeconds,
  { thresholdRatio = 0.1, minSeconds = 0.05 } = {},
) {
  if (!(frameSeconds > 0)) throw new Error("frameSeconds must be positive");
  let loudest = 0;
  for (const value of envelope) loudest = Math.max(loudest, value);
  if (loudest <= 0) return [];
  const threshold = loudest * thresholdRatio;
  const regions = [];
  let start = -1;
  for (let frame = 0; frame <= envelope.length; frame += 1) {
    const loud = frame < envelope.length && envelope[frame] >= threshold;
    if (loud && start < 0) {
      start = frame;
    } else if (!loud && start >= 0) {
      const seconds = (frame - start) * frameSeconds;
      if (seconds >= minSeconds - 1e-9) {
        regions.push({ start: start * frameSeconds, end: frame * frameSeconds });
      }
      start = -1;
    }
  }
  return regions;
}

function normalized(values) {
  const length = values.length;
  let sum = 0;
  let square = 0;
  for (const value of values) {
    sum += value;
    square += value * value;
  }
  const mean = sum / length;
  const variance = square / length - mean * mean;
  if (!(variance > 1e-12)) throw new Error("an alignment window has no signal");
  const deviation = Math.sqrt(variance);
  return Float64Array.from(values, (value) => (value - mean) / deviation);
}

/** Normalized correlation of a window with one source slice. */
function correlation(source, start, window) {
  const length = window.length;
  let sum = 0;
  let square = 0;
  for (let index = 0; index < length; index += 1) {
    const value = source[start + index];
    sum += value;
    square += value * value;
  }
  const mean = sum / length;
  const variance = square / length - mean * mean;
  if (!(variance > 1e-12)) return 0;
  const deviation = Math.sqrt(variance);
  let dot = 0;
  for (let index = 0; index < length; index += 1) {
    dot += ((source[start + index] - mean) / deviation) * window[index];
  }
  return dot / length;
}

/**
 * Finds the fixture time at which the source audio starts, from several
 * independent speech windows. Every window must have one clear match and all
 * matches must agree; otherwise the alignment is refused as ambiguous.
 */
export function alignEnvelopes({
  source,
  fixture,
  frameSeconds,
  windows,
  minScore = 0.6,
  minMargin = 0.05,
  separationSeconds = 1,
}) {
  if (!(frameSeconds > 0)) throw new Error("frameSeconds must be positive");
  if (!Array.isArray(windows) || windows.length < 2) {
    throw new Error("alignment needs at least two independent windows");
  }
  const separationFrames = Math.max(1, Math.round(separationSeconds / frameSeconds));
  const results = [];

  for (const window of windows) {
    const startFrame = Math.round(window.start / frameSeconds);
    const endFrame = Math.round(window.end / frameSeconds);
    if (startFrame < 0 || endFrame > fixture.length || endFrame - startFrame < 3) {
      throw new Error("an alignment window lies outside the fixture or is too short");
    }
    const windowValues = normalized(Array.from(fixture.slice(startFrame, endFrame)));
    const length = windowValues.length;
    const last = source.length - length;
    if (last < 0) throw new Error("the source is shorter than an alignment window");

    const scores = new Float64Array(last + 1);
    let best = 0;
    for (let offset = 0; offset <= last; offset += 1) {
      scores[offset] = correlation(source, offset, windowValues);
      if (scores[offset] > scores[best]) best = offset;
    }
    let second = -1;
    for (let offset = 0; offset <= last; offset += 1) {
      if (Math.abs(offset - best) < separationFrames) continue;
      if (second < 0 || scores[offset] > scores[second]) second = offset;
    }
    if (second < 0) throw new Error("an alignment window has no independent second match");
    if (scores[best] < minScore) {
      throw new Error(
        `alignment match is weak (${scores[best].toFixed(3)} < ${minScore}) at ${(
          startFrame * frameSeconds
        ).toFixed(2)}s`,
      );
    }
    if (scores[best] - scores[second] < minMargin) {
      throw new Error(
        `alignment is ambiguous at ${(startFrame * frameSeconds).toFixed(2)}s: ${scores[best].toFixed(
          3,
        )} vs ${scores[second].toFixed(3)}`,
      );
    }
    results.push({
      startSeconds: startFrame * frameSeconds,
      endSeconds: endFrame * frameSeconds,
      offsetSeconds: (startFrame - best) * frameSeconds,
      score: scores[best],
      secondScore: scores[second],
    });
  }

  const offsetSeconds = results.reduce((sum, result) => sum + result.offsetSeconds, 0) / results.length;
  for (const result of results) {
    if (Math.abs(result.offsetSeconds - offsetSeconds) > frameSeconds + 1e-9) {
      throw new Error(
        `alignment windows disagree: ${results.map((item) => item.offsetSeconds.toFixed(3)).join(", ")}`,
      );
    }
  }
  return { offsetSeconds, windows: results };
}

/** Sorts and joins touching or overlapping ranges. */
export function mergeRegions(regions) {
  const sorted = regions
    .map(([start, end]) => [Math.min(start, end), Math.max(start, end)])
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1e-9) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** Union length of the regions. */
export function regionSeconds(regions) {
  return mergeRegions(regions).reduce((sum, [start, end]) => sum + (end - start), 0);
}

/** Seconds of the regions covered by sequence items of one kind. */
export function coveredSeconds(regions, items, kind) {
  let total = 0;
  for (const [start, end] of mergeRegions(regions)) {
    for (const item of items) {
      if (item.kind !== kind) continue;
      const from = Math.max(start, item.inSeconds);
      const to = Math.min(end, item.outSeconds);
      if (to > from) total += to - from;
    }
  }
  return total;
}

export const ATTEMPT_THRESHOLDS = {
  // The spoiled speech must be gone and the good speech must be kept. The
  // walkthrough prints the actual ratios.
  spoiledRemoved: 0.8,
  spoiledKeptMax: 0.05,
  goodKept: 0.8,
  goodRemovedMax: 0.1,
};

/**
 * Proves that the spoiled speech is removed and the good speech is kept. The
 * ratios are computed from the actual speech regions, so a short spoiled range
 * must overlap real removed material; a nearby removed range does not count.
 */
export function attemptEvidence({
  spoiledRegions,
  goodRegions,
  items,
  thresholds = ATTEMPT_THRESHOLDS,
}) {
  const spoiledTotal = regionSeconds(spoiledRegions);
  const goodTotal = regionSeconds(goodRegions);
  const spoiledRemoved = coveredSeconds(spoiledRegions, items, "removed");
  const spoiledKept = coveredSeconds(spoiledRegions, items, "clip");
  const goodKept = coveredSeconds(goodRegions, items, "clip");
  const goodRemoved = coveredSeconds(goodRegions, items, "removed");
  const ratio = (part, whole) => (whole > 0 ? part / whole : 0);
  const result = {
    spoiled: {
      total: spoiledTotal,
      removed: spoiledRemoved,
      kept: spoiledKept,
      removedRatio: ratio(spoiledRemoved, spoiledTotal),
      keptRatio: ratio(spoiledKept, spoiledTotal),
    },
    good: {
      total: goodTotal,
      removed: goodRemoved,
      kept: goodKept,
      removedRatio: ratio(goodRemoved, goodTotal),
      keptRatio: ratio(goodKept, goodTotal),
    },
    failures: [],
    ok: false,
  };
  if (spoiledTotal <= 0) result.failures.push("the spoiled speech region is empty");
  if (goodTotal <= 0) result.failures.push("the good speech region is empty");
  if (result.spoiled.removedRatio < thresholds.spoiledRemoved) {
    result.failures.push(
      `the spoiled speech is only ${(result.spoiled.removedRatio * 100).toFixed(1)}% removed`,
    );
  }
  if (result.spoiled.keptRatio > thresholds.spoiledKeptMax) {
    result.failures.push(
      `the spoiled speech is ${(result.spoiled.keptRatio * 100).toFixed(1)}% kept`,
    );
  }
  if (result.good.keptRatio < thresholds.goodKept) {
    result.failures.push(
      `the good speech is only ${(result.good.keptRatio * 100).toFixed(1)}% kept`,
    );
  }
  if (result.good.removedRatio > thresholds.goodRemovedMax) {
    result.failures.push(
      `the good speech is ${(result.good.removedRatio * 100).toFixed(1)}% removed`,
    );
  }
  result.ok = result.failures.length === 0;
  return result;
}
