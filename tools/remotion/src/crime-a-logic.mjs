/**
 * Pure timing, layout and prop helpers for the crime-a story templates
 * (true_crime_demo_20261128). No React here: every value is a frame count,
 * a share, a pixel size or a string, so the tests run without a renderer.
 */
import { safeInset } from "./layout.mjs";

/** Every reveal ends by this share of the scene length. */
export const REVEAL_END_SHARE = 0.7;

/** Average glyph width of the condensed face, in em, with its tracking. */
const CONDENSED_GLYPH_EM = 0.46;

/** A condensed run never shrinks below this share of its base size. */
const CONDENSED_FLOOR_SHARE = 0.4;

/** Advance width of the monospace serif (Courier Prime), in em. */
const MONO_GLYPH_EM = 0.6;

/** Timelines with up to this many events show all of them at once. */
const TIMELINE_FULL_VIEW_MAX = 5;

/** Events shown side by side when a timeline pans. */
const TIMELINE_PAN_COLUMNS = 3;

export { safeInset };

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

/** Frame window from two shares of the scene length. The end never passes REVEAL_END_SHARE. */
export function shareWindow(durationFrames, fromShare, toShare) {
  const end = Math.min(toShare, REVEAL_END_SHARE);
  return {
    start: Math.round(durationFrames * fromShare),
    end: Math.round(durationFrames * end),
  };
}

/** Spreads `count` reveal windows evenly over a share of the scene. Each window ends before the next starts. */
export function revealWindows(count, durationFrames, fromShare = 0.08, toShare = 0.6) {
  if (count <= 0) {
    return [];
  }
  const span = shareWindow(durationFrames, fromShare, toShare);
  const slot = (span.end - span.start) / count;
  return Array.from({ length: count }, (_, index) => {
    const offset = span.start + index * slot;
    const start = Math.round(offset);
    const end = Math.min(span.end, Math.max(start + 1, Math.round(offset + slot * 0.9)));
    return { start, end };
  });
}

/** Linear 0 → 1 across a window, clamped. A window with no length jumps at its end. */
export function windowProgress(frame, window) {
  if (window.end <= window.start) {
    return frame >= window.end ? 1 : 0;
  }
  return clamp01((frame - window.start) / (window.end - window.start));
}

/** Cubic ease-out for a 0 → 1 value. */
export function easeOutCubic(value) {
  const t = clamp01(value);
  return 1 - (1 - t) ** 3;
}

/** How many characters of a text show at a frame. The text types across its window. */
export function typedCharCount(frame, window, length) {
  return Math.floor(windowProgress(frame, window) * length);
}

/** The counted value at a frame, ease-out across its window. */
export function countUpValue(frame, window, target) {
  return Math.round(easeOutCubic(windowProgress(frame, window)) * target);
}

/** Whole number with a comma every three digits. Negative values keep their sign. */
export function formatThousands(value) {
  if (!Number.isFinite(value)) {
    return "0";
  }
  const digits = Math.round(Math.abs(value)).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return value < 0 && grouped !== "0" ? `-${grouped}` : grouped;
}

/** On for half of each period, starting on. */
export function blinkOn(frame, fps, periodSeconds = 1) {
  return Math.floor(frame / fps / (periodSeconds / 2)) % 2 === 0;
}

/** Red glow strength from 0 to 1. It is 0 before `landedFrame`, ramps up, then breathes. */
export function glowPulse(frame, landedFrame, fps) {
  if (frame < landedFrame) {
    return 0;
  }
  const seconds = (frame - landedFrame) / fps;
  const ramp = clamp01(seconds / 0.5);
  return ramp * (0.7 + 0.3 * Math.sin((2 * Math.PI * seconds) / 1.6));
}

/** Opacity for a one-frame flicker at `atSeconds`, with a weaker frame after it. */
export function flickerAlpha(frame, fps, atSeconds) {
  const at = Math.round(atSeconds * fps);
  if (frame === at) {
    return 0.35;
  }
  if (frame === at + 1) {
    return 0.7;
  }
  return 1;
}

/** RGB channel split in pixels. It starts at `maxOffset` and settles to 0 at `settleFrames`. */
export function channelOffset(frame, settleFrames, maxOffset) {
  if (settleFrames <= 0 || frame >= settleFrames) {
    return 0;
  }
  return maxOffset * (1 - easeOutCubic(frame / settleFrames));
}

/** Horizontal jitter in pixels for one slice during a glitch. It is 0 after `glitchFrames`. */
export function sliceJitter(frame, glitchFrames, index, amplitude) {
  if (frame >= glitchFrames) {
    return 0;
  }
  const seed = Math.sin((frame + 1) * 12.9898 + (index + 1) * 78.233) * 43758.5453;
  const noise = seed - Math.floor(seed);
  return (noise * 2 - 1) * amplitude;
}

/** Font size that keeps a condensed run on `lines` lines inside `usableWidth`. */
export function condensedFontSize(text, usableWidth, base, lines = 1) {
  const glyphs = Math.max(1, text.length);
  const fit = Math.floor((usableWidth * lines) / (glyphs * CONDENSED_GLYPH_EM));
  return Math.min(base, Math.max(Math.round(base * CONDENSED_FLOOR_SHARE), fit));
}

/** Size and line count of a condensed title. It stays on one line when one line fits at 40 percent of the base size or more, and goes to `maxLines` otherwise. */
export function fitTitle(text, usableWidth, base, maxLines = 2) {
  const glyphs = Math.max(1, text.length);
  const floor = Math.round(base * CONDENSED_FLOOR_SHARE);
  for (let lines = 1; lines < maxLines; lines += 1) {
    const fit = Math.floor((usableWidth * lines) / (glyphs * CONDENSED_GLYPH_EM));
    if (fit >= floor) {
      return { size: Math.min(base, fit), lines };
    }
  }
  const fit = Math.floor((usableWidth * maxLines) / (glyphs * CONDENSED_GLYPH_EM));
  return { size: Math.min(base, Math.max(floor, fit)), lines: maxLines };
}

/** Number of lines a monospace text takes when it wraps at whole words in `charsPerLine` characters. */
export function wrapLineCount(text, charsPerLine) {
  const limit = Math.max(1, Math.floor(charsPerLine));
  const words = text.split(/\s+/).filter((word) => word !== "");
  let lines = 1;
  let used = 0;
  for (const word of words) {
    const length = word.length;
    const needed = used === 0 ? length : used + 1 + length;
    if (needed <= limit) {
      used = needed;
      continue;
    }
    if (used > 0) {
      lines += 1;
      used = 0;
    }
    if (length <= limit) {
      used = length;
    } else {
      const full = Math.ceil(length / limit);
      lines += full - 1;
      used = length - (full - 1) * limit;
    }
  }
  return lines;
}

/** Number of events a timeline shows side by side. */
export function timelineColumns(count) {
  return count <= TIMELINE_FULL_VIEW_MAX ? Math.max(1, count) : TIMELINE_PAN_COLUMNS;
}

/** Width of one timeline slot. A short timeline shows every event; a long one pans three at a time. */
export function timelineSlot(count, viewWidth) {
  return viewWidth / timelineColumns(count);
}

/** Lines the tallest timeline label needs in a column of `columnWidth` pixels. */
export function timelineLabelLines(labels, columnWidth, fontSize) {
  const charsPerLine = columnWidth / (fontSize * MONO_GLYPH_EM);
  return labels.reduce((most, label) => Math.max(most, wrapLineCount(label, charsPerLine)), 1);
}

/** Position of the camera along the timeline, as an event index. It moves from one event to the next during that event's window. */
export function cameraIndexAt(frame, windows) {
  let index = 0;
  for (let i = 1; i < windows.length; i += 1) {
    if (frame < windows[i].start) {
      break;
    }
    index = i - 1 + easeOutCubic(windowProgress(frame, windows[i]));
  }
  return index;
}

/** Horizontal camera offset in pixels that centers an event index, clamped to the timeline length. */
export function timelineCameraOffset(index, count, slot, viewWidth) {
  const maxOffset = Math.max(0, count * slot - viewWidth);
  const target = slot * (index + 0.5) - viewWidth / 2;
  return Math.min(maxOffset, Math.max(0, target));
}

const FIELD_LABEL_RATIO = 0.6;
const FIELD_GAP_RATIO = 0.65;
const FIELD_LINE_RATIO = 1.25;
const FIELD_FLOOR_SHARE = 0.5;

function fieldSizes(valueSize) {
  return {
    valueSize,
    labelSize: Math.max(1, Math.round(valueSize * FIELD_LABEL_RATIO)),
    gap: Math.round(valueSize * FIELD_GAP_RATIO),
  };
}

function fieldsHeight(fields, columnWidth, sizes) {
  const charsPerLine = columnWidth / (sizes.valueSize * MONO_GLYPH_EM);
  return fields.reduce((sum, field, index) => {
    const lines = wrapLineCount(field.value, charsPerLine);
    const block = sizes.labelSize * FIELD_LINE_RATIO + lines * sizes.valueSize * FIELD_LINE_RATIO;
    return sum + block + (index < fields.length - 1 ? sizes.gap : 0);
  }, 0);
}

/** Label size, value size and gap that fit the fields in `availableHeight`. The value size steps down from `baseValueSize` and never goes below half of it. */
export function caseFieldLayout(fields, columnWidth, availableHeight, baseValueSize) {
  const floor = Math.max(1, Math.round(baseValueSize * FIELD_FLOOR_SHARE));
  for (let valueSize = Math.round(baseValueSize); valueSize >= floor; valueSize -= 1) {
    const sizes = fieldSizes(valueSize);
    if (fieldsHeight(fields, columnWidth, sizes) <= availableHeight) {
      return sizes;
    }
  }
  return fieldSizes(floor);
}

/** A cue may land no later than this share of the scene length. */
export const CUE_END_SHARE = 0.92;

/** Seconds that a cued label takes to type. */
const CUE_TYPE_SECONDS = 1.2;

/** Seconds before a cued event that the camera starts to pan. */
const CUE_PAN_SECONDS = 0.8;

/** Seconds that a cued count takes to land. */
const COUNT_SECONDS = 1.2;

/** Frame that a cue lands on, clamped into [0, CUE_END_SHARE × scene]. Undefined when the cue is not a number. */
export function cueFrame(seconds, fps, durationFrames) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) {
    return undefined;
  }
  const cap = Math.round(durationFrames * CUE_END_SHARE);
  return Math.min(cap, Math.max(0, Math.round(seconds * fps)));
}

/** Start of an uncued item. It sits halfway between its cued neighbours, or one slot after or before the nearest cue. */
function spreadStart(cued, index, slot, cap) {
  let prev = -1;
  for (let j = index - 1; j >= 0; j -= 1) {
    if (cued[j] !== undefined) {
      prev = j;
      break;
    }
  }
  let next = -1;
  for (let j = index + 1; j < cued.length; j += 1) {
    if (cued[j] !== undefined) {
      next = j;
      break;
    }
  }
  let start;
  if (prev >= 0 && next >= 0) {
    start = cued[prev] + ((index - prev) * (cued[next] - cued[prev])) / (next - prev);
  } else if (prev >= 0) {
    start = cued[prev] + (index - prev) * slot;
  } else {
    start = cued[next] - (next - index) * slot;
  }
  return Math.min(cap, Math.max(0, Math.round(start)));
}

/**
 * Reveal window of each item. With no cue, the even `fallback` windows stay as they are.
 * With cues, a cued item starts at its cue, an uncued item goes between its neighbours,
 * starts never go backward, and every window ends by the cue cap.
 */
export function cuedWindows(cues, durationFrames, fps, fallback) {
  const cued = cues.map((seconds) => cueFrame(seconds, fps, durationFrames));
  if (cued.every((frame) => frame === undefined)) {
    return fallback;
  }
  const cap = Math.round(durationFrames * CUE_END_SHARE);
  const count = fallback.length;
  const slot = count > 1 ? Math.max(1, (fallback[count - 1].start - fallback[0].start) / (count - 1)) : Math.max(1, Math.round(fps));
  const typeFrames = Math.max(1, Math.round(CUE_TYPE_SECONDS * fps));
  const starts = cued.map((frame, index) => (frame !== undefined ? frame : spreadStart(cued, index, slot, cap)));
  const ordered = starts.map((start, index) => (index === 0 ? start : Math.max(start, starts[index - 1])));

  return ordered.map((start, index) => {
    const next = index + 1 < count ? ordered[index + 1] : cap;
    const base = fallback[index].end - fallback[index].start;
    const length = cued[index] === undefined ? Math.max(1, base) : Math.max(base, typeFrames);
    let end = Math.min(cap, start + length);
    if (index + 1 < count && next > start) {
      end = Math.min(end, next);
    }
    return { start, end: Math.max(start, end) };
  });
}

/** Camera windows: each one pans to its event before the event lands. */
export function cameraWindows(windows, fps) {
  const pan = Math.max(1, Math.round(CUE_PAN_SECONDS * fps));
  return windows.map((window) => ({ start: Math.max(0, window.start - pan), end: window.start }));
}

/** Key points of the timeline line. The line tip reaches each event as the camera pans to it. */
export function timelineLineKeys(windows, fps) {
  const count = windows.length;
  if (count === 0) {
    return [
      { frame: 0, value: 0 },
      { frame: 1, value: 1 },
    ];
  }
  const pan = Math.max(1, Math.round(CUE_PAN_SECONDS * fps));
  const keys = [{ frame: 0, value: 0 }];
  windows.forEach((window, index) => {
    keys.push({ frame: Math.max(0, window.start - pan), value: (index + 0.5) / count });
  });
  keys.push({ frame: windows[count - 1].start, value: 1 });
  return keys;
}

/** Linear value between key points, held before the first and after the last. */
export function interpolateKeys(frame, keys) {
  if (frame <= keys[0].frame) {
    return keys[0].value;
  }
  for (let i = 1; i < keys.length; i += 1) {
    const from = keys[i - 1];
    const to = keys[i];
    if (frame <= to.frame) {
      if (to.frame <= from.frame) {
        return to.value;
      }
      return from.value + ((to.value - from.value) * (frame - from.frame)) / (to.frame - from.frame);
    }
  }
  return keys[keys.length - 1].value;
}

/** Count, label and sub-label windows of a stat counter. A cued count starts at its cue. */
export function statWindows(durationFrames, fps, countCue) {
  const cap = Math.round(durationFrames * CUE_END_SHARE);
  if (countCue === undefined) {
    return {
      count: shareWindow(durationFrames, 0.08, 0.55),
      label: shareWindow(durationFrames, 0.5, 0.66),
      sub: shareWindow(durationFrames, 0.6, 0.7),
    };
  }
  const count = { start: countCue, end: Math.min(cap, countCue + Math.round(COUNT_SECONDS * fps)) };
  const label = { start: count.end, end: Math.min(cap, count.end + Math.round(0.8 * fps)) };
  const sub = { start: label.end, end: Math.min(cap, label.end + Math.round(0.6 * fps)) };
  return { count, label, sub };
}

/** Text from a prop. A missing, null or non-text value gives the fallback. */
export function textOr(value, fallback) {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return fallback;
}

/** Text from a prop, or undefined when the prop is missing or blank. */
export function optionalText(value) {
  const text = textOr(value, "");
  return text.trim() === "" ? undefined : text;
}

/** Finite number from a prop. A numeric string such as "2,400,000" is read. Anything else gives the fallback. */
export function numberOr(value, fallback) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : fallback;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.replace(/[,\s]/g, ""));
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

/** The items of a list that are plain objects. Other items are dropped. */
export function objectItems(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item) => item !== null && typeof item === "object" && !Array.isArray(item));
}

/** Cue seconds from a plain value. Anything that is not a finite number gives undefined. */
function cueSeconds(value) {
  return numberOr(value, undefined);
}

/** Cue seconds from a `{ cueSeconds }` prop object. */
function cueProp(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? cueSeconds(value.cueSeconds) : undefined;
}

/** A cue that did not resolve carries no time; the owning visual stays hidden. */
export function cueRevealFrame(cueSeconds, suppressed, fps, total, fallback) {
  return suppressed === true ? null : (cueFrame(cueSeconds, fps, total) ?? fallback);
}

export function normalizeCrimeTitleProps(props) {
  const source = props ?? {};
  return {
    title: optionalText(source.title) ?? "UNTITLED CASE",
    kicker: optionalText(source.kicker),
    stamp: optionalText(source.stamp),
    stampCueSeconds: cueProp(source.stampCue),
    ...(source.stampCueSuppressed === true ? { stampCueSuppressed: true } : {}),
  };
}

export function normalizeStatCounterProps(props) {
  const source = props ?? {};
  return {
    value: numberOr(source.value, 0),
    prefix: textOr(source.prefix, ""),
    suffix: textOr(source.suffix, ""),
    label: textOr(source.label, ""),
    sublabel: optionalText(source.sublabel),
    countCueSeconds: cueProp(source.countCue),
    ...(source.countCueSuppressed === true ? { countCueSuppressed: true } : {}),
  };
}

export function normalizeCaseFileProps(props) {
  const source = props ?? {};
  const fields = objectItems(source.fields)
    .map((field) => ({
      label: textOr(field.label, ""),
      value: textOr(field.value, ""),
      cueSeconds: cueSeconds(field.cueSeconds),
    }))
    .filter((field) => field.label !== "" || field.value !== "");
  return {
    title: optionalText(source.title) ?? "UNKNOWN",
    fields,
    stamp: optionalText(source.stamp),
    photoLabel: optionalText(source.photoLabel),
    stampCueSeconds: cueProp(source.stampCue),
    ...(source.stampCueSuppressed === true ? { stampCueSuppressed: true } : {}),
  };
}

export function normalizeTimelineProps(props) {
  const source = props ?? {};
  const events = objectItems(source.events)
    .map((event) => ({
      time: textOr(event.time, ""),
      label: textOr(event.label, ""),
      cueSeconds: cueSeconds(event.cueSeconds),
    }))
    .filter((event) => event.time !== "" || event.label !== "");
  return {
    title: optionalText(source.title),
    events,
  };
}
