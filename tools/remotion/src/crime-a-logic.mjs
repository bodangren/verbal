/**
 * Pure timing and format helpers for the crime-a story templates
 * (true_crime_demo_20261128). No React here: every value is a frame count,
 * a share, a pixel offset or a string, so the tests run without a renderer.
 */
import { safeInset } from "./layout.mjs";

/** Every reveal ends by this share of the scene length. */
export const REVEAL_END_SHARE = 0.7;

/** Average glyph width of the condensed face, in em, with its tracking. */
const CONDENSED_GLYPH_EM = 0.46;

/** A condensed run never shrinks below this share of its base size. */
const CONDENSED_FLOOR_SHARE = 0.4;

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

/** Width of one timeline slot. Three events show at once; fewer events share the width. */
export function timelineSlot(count, viewWidth) {
  const columns = Math.min(3, Math.max(1, count));
  return viewWidth / columns;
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
