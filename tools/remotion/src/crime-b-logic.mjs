/** Share of a scene that stays on screen after the reveal finishes. */
export const HOLD_RATIO = 0.7;

/** Clamp a ratio to the range from zero to one. */
export function clamp01(value) {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/** Total frames of a scene, with a floor of one frame. */
export function sceneLengthFrames(durationSeconds, fps) {
  const seconds = Number.isFinite(durationSeconds) ? Math.max(0, durationSeconds) : 0;
  const rate = Number.isFinite(fps) ? Math.max(1, fps) : 30;
  return Math.max(1, Math.round(seconds * rate));
}

/** Last frame of the reveal, expressed as a share of the scene. */
export function revealEndFrame(durationSeconds, fps, endRatio = HOLD_RATIO) {
  return Math.max(1, Math.round(sceneLengthFrames(durationSeconds, fps) * clamp01(endRatio)));
}

/**
 * Start frames of N items, spread evenly from startRatio to endRatio.
 *
 * The last item starts at or before endRatio, so the scene holds its final
 * state for the remaining part of the duration.
 */
export function revealSchedule(
  count,
  durationSeconds,
  fps,
  startRatio = 0.05,
  endRatio = HOLD_RATIO,
) {
  const items = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (items === 0) {
    return [];
  }
  const total = sceneLengthFrames(durationSeconds, fps);
  const first = Math.round(total * clamp01(startRatio));
  const last = Math.max(first, Math.round(total * clamp01(endRatio)));
  if (items === 1) {
    return [first];
  }
  return Array.from(
    { length: items },
    (_, index) => Math.round(first + ((last - first) * index) / (items - 1)),
  );
}

/**
 * Split a line into plain and [[redacted]] segments, in reading order.
 *
 * Every segment carries its text and a redacted flag. Unmatched brackets stay
 * in plain text, so a malformed line never hides its content.
 */
export function parseRedactions(line) {
  const source = typeof line === "string" ? line : "";
  const segments = [];
  const marker = /\[\[([\s\S]*?)\]\]/g;
  let cursor = 0;
  let match = marker.exec(source);

  while (match !== null) {
    if (match.index > cursor) {
      segments.push({ text: source.slice(cursor, match.index), redacted: false });
    }
    if (match[1].length > 0) {
      segments.push({ text: match[1], redacted: true });
    }
    cursor = marker.lastIndex;
    match = marker.exec(source);
  }
  if (cursor < source.length) {
    segments.push({ text: source.slice(cursor), redacted: false });
  }
  return segments;
}

/**
 * Split a line into rows of at most `maxChars` characters.
 *
 * Breaks fall on spaces. A word longer than the limit is cut into chunks.
 */
export function wrapLine(line, maxChars) {
  const source = typeof line === "string" ? line : "";
  const width = Math.max(1, Math.floor(Number.isFinite(maxChars) ? maxChars : 1));
  if (source.length <= width) {
    return [source];
  }
  const rows = [];
  let row = "";
  for (const word of source.split(" ")) {
    if (word.length > width) {
      if (row !== "") {
        rows.push(row);
        row = "";
      }
      for (let index = 0; index < word.length; index += width) {
        rows.push(word.slice(index, index + width));
      }
      continue;
    }
    const candidate = row === "" ? word : `${row} ${word}`;
    if (candidate.length <= width) {
      row = candidate;
    } else {
      rows.push(row);
      row = word;
    }
  }
  if (row !== "") {
    rows.push(row);
  }
  return rows.length > 0 ? rows : [""];
}

/**
 * Characters visible at `frame`, typed evenly between two frames.
 *
 * Newlines count as characters, so callers can split a typed block into lines.
 */
export function typedCharactersAt(frame, text, startFrame = 0, endFrame = 1) {
  const source = typeof text === "string" ? text : "";
  const length = source.length;
  if (length === 0) {
    return 0;
  }
  const at = Number.isFinite(frame) ? frame : 0;
  const start = Number.isFinite(startFrame) ? startFrame : 0;
  const end = Number.isFinite(endFrame) ? endFrame : start + 1;
  if (at < start) {
    return 0;
  }
  if (end <= start || at >= end) {
    return length;
  }
  const share = (at - start) / (end - start);
  return Math.min(length, Math.floor(length * share));
}
