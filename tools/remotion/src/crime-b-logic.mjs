/** Share of a scene that stays on screen after the reveal finishes. */
export const HOLD_RATIO = 0.7;

/** Convert a prop to text. Null and undefined become the fallback. */
export function toText(value, fallback = "") {
  if (value === null || value === undefined) {
    return fallback;
  }
  return typeof value === "string" ? value : String(value);
}

/** Convert a numeric prop, keeping a positive finite value or the fallback. */
export function toPositive(value, fallback) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Drop null and non-object entries from a list prop. */
export function toRecords(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item) => item !== null && typeof item === "object" && !Array.isArray(item));
}

/** Convert each item of a list prop to text. */
export function toTextLines(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => toText(item));
}

/** Normalise every prop of an evidence board before it reaches the component. */
export function normalizeEvidenceBoardProps(props) {
  const input = asRecord(props);
  return {
    title: toText(input.title),
    cards: toRecords(input.cards).map((card) => ({
      label: toText(card.label),
      caption: toText(card.caption),
      icon: toText(card.icon),
      cueSeconds: toCue(card.cueSeconds),
    })),
  };
}

/** Convert a line that may be a string or a cued object into one view. */
export function cueLine(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { text: toText(value), cueSeconds: null };
  }
  const record = asRecord(value);
  return { text: toText(record.text), cueSeconds: toCue(record.cueSeconds) };
}

/** Normalise a list of string or cued-object lines. */
export function cueLines(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map(cueLine);
}

/** Normalise every prop of a redacted document before it reaches the component. */
export function normalizeRedactedDocumentProps(props) {
  const input = asRecord(props);
  return { title: toText(input.title), lines: cueLines(input.lines) };
}

/** Normalise every prop of a map pin before it reaches the component. */
export function normalizeMapPinProps(props) {
  const input = asRecord(props);
  return {
    title: toText(input.title),
    location: toText(input.location),
    label: toText(input.label),
    sublabel: toText(input.sublabel),
    coords: toText(input.coords),
    pinCueSeconds: toCue(asRecord(input.pinCue).cueSeconds),
    ...(input.pinCueSuppressed === true ? { pinCueSuppressed: true } : {}),
  };
}

/** Normalise every prop of a typewriter letter before it reaches the component. */
export function normalizeTypewriterLetterProps(props) {
  const input = asRecord(props);
  return {
    header: toText(input.header),
    lines: cueLines(input.lines),
    signature: toText(input.signature),
  };
}

/** Read a cue value. Invalid values become null. */
export function toCue(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const seconds = typeof value === "number" ? value : Number(value);
  return Number.isFinite(seconds) ? seconds : null;
}

/** A suppressed cue has no drop frame, so the pin is not drawn. */
export function pinDropFrame(cueSeconds, suppressed, frames, fps) {
  if (suppressed === true) {
    return null;
  }
  const cue = toCue(cueSeconds);
  if (cue === null) {
    return Math.round(frames * 0.2);
  }
  return Math.max(1, Math.min(Math.floor(frames * 0.92), Math.round(cue * fps)));
}

/** Clamp a cue into the range from zero to 0.92 of the scene duration. */
export function toCueSeconds(value, durationSeconds, ratio = 0.92) {
  const cue = toCue(value);
  if (cue === null || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  const clamped = Math.min(durationSeconds * ratio, Math.max(0, cue));
  return Math.round(clamped * 1000) / 1000;
}

/**
 * Reveal frames for a list of cues.
 *
 * Cued items land on their cue. Uncued items land halfway between neighbours.
 * Frames stay ordered and never pass 0.92 of the scene.
 */
export function cueSchedule(cues, durationSeconds, fps, startRatio = 0.05, endRatio = HOLD_RATIO) {
  const total = sceneLengthFrames(durationSeconds, fps);
  const maxFrame = Math.max(0, Math.floor(total * 0.92));
  const fallback = revealSchedule(cues.length, durationSeconds, fps, startRatio, endRatio).map((frame) =>
    Math.min(frame, maxFrame),
  );
  const explicit = cues.map((cue) => {
    const seconds = toCueSeconds(cue, durationSeconds);
    return seconds === null ? null : Math.min(maxFrame, Math.round(seconds * fps));
  });
  if (!explicit.some((frame) => frame !== null)) {
    return fallback;
  }
  const frames = [];
  explicit.forEach((frame, index) => {
    let chosen = frame;
    if (chosen === null) {
      const previous = explicit.reduce((last, value, at) => (at < index && value !== null ? at : last), -1);
      const next = explicit.findIndex((value, at) => at > index && value !== null);
      const left = previous >= 0 ? explicit[previous] : Math.round(total * startRatio);
      const right = next >= 0 ? explicit[next] : maxFrame;
      chosen = Math.round((left + right) / 2);
    }
    const floor = index === 0 ? 0 : frames[index - 1];
    frames.push(Math.min(maxFrame, Math.max(chosen, floor)));
  });
  return frames;
}

/**
 * Typing windows for cued lines.
 *
 * A cued line starts on its cue. Each line ends before the next cue, or at
 * 0.88 of the scene for the last line.
 */
export function typingSchedule(lines, durationSeconds, fps) {
  const total = sceneLengthFrames(durationSeconds, fps);
  const lastFrame = Math.max(2, Math.floor(total * 0.88));
  const cues = lines.map((line) => {
    const seconds = toCueSeconds(line.cueSeconds, durationSeconds);
    return seconds === null ? null : Math.min(lastFrame - 2, Math.round(seconds * fps));
  });
  const fallback = revealSchedule(lines.length, durationSeconds, fps, 0.05, 0.66);
  const result = [];
  let previousEnd = 0;
  cues.forEach((cue, index) => {
    const start = Math.min(lastFrame - 2, Math.max(cue === null ? fallback[index] : cue, previousEnd, 0));
    const nextCue = cues[index + 1];
    const nextStart =
      index + 1 >= cues.length
        ? null
        : nextCue !== null
          ? nextCue
          : Math.min(lastFrame - 2, fallback[index + 1]);
    const limit = nextStart === null ? lastFrame : Math.min(lastFrame, nextStart - 1);
    const end = Math.min(lastFrame, Math.max(start + 2, limit));
    result.push({ startFrame: start, endFrame: end });
    previousEnd = end;
  });
  return result;
}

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
 * Fit text into a fixed number of rows by shrinking its font size.
 *
 * Returns the chosen size and the wrapped rows, shortest font last.
 */
export function fitWrappedText(text, widthPx, basePx, budgetChars, maxRows, glyphEm = 0.62) {
  const source = toText(text);
  const rowsFor = (size) =>
    wrapLine(source, Math.max(4, Math.floor(widthPx / (size * glyphEm))));
  let size = Math.max(basePx * 0.5, Math.min(basePx, (basePx * budgetChars) / Math.max(1, source.length)));
  let rows = rowsFor(size);
  while (rows.length > maxRows && size > basePx * 0.28) {
    size *= 0.92;
    rows = rowsFor(size);
  }
  return { size, rows };
}

/**
 * Shrink a block of text until its wrapped rows fit a maximum height.
 *
 * The row heights use `lineHeight` times the font size plus `gapPx` per line.
 */
export function fitRows(lines, widthPx, maxHeightPx, basePx, gapPx, glyphEm = 0.62, lineHeight = 1.6) {
  const source = lines.map((line) => toText(line));
  const usable = Math.max(4, widthPx);
  const measure = (size) => {
    const rows = source.map((line) => wrapLine(line, Math.max(4, Math.floor(usable / (size * glyphEm)))));
    const height = rows.reduce((sum, row) => sum + row.length * size * lineHeight + gapPx, 0);
    return { size, rows, height };
  };
  let result = measure(basePx);
  while (result.height > maxHeightPx && result.size > basePx * 0.28) {
    result = measure(result.size * 0.92);
  }
  return result;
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
