/** Share of the frame width kept clear on each side of a slide. */
export const SAFE_AREA_RATIO = 0.07;

/** Title size at the design width, in pixels. */
export const TITLE_BASE_SIZE = 96;

/** Average glyph width of the title face, in em. */
const AVERAGE_GLYPH_EM = 0.56;

/** A title may wrap to this many lines before its size steps down. */
const MAX_TITLE_LINES = 3;

/** A title never shrinks below this share of its base size. */
const MIN_TITLE_SHARE = 0.5;

/** Horizontal inset of the safe area, in pixels. */
export function safeInset(width) {
  return Math.round(width * SAFE_AREA_RATIO);
}

/**
 * Font size that keeps a title inside the safe area.
 *
 * The size steps down only when the text would need more than
 * MAX_TITLE_LINES lines at the base size, and never below half the base.
 */
export function titleFontSize(text, width, base = TITLE_BASE_SIZE) {
  const usable = width - 2 * safeInset(width);
  const glyphs = Math.max(1, text.length);
  const fit = Math.floor((usable * MAX_TITLE_LINES) / (glyphs * AVERAGE_GLYPH_EM));
  const floor = Math.round(base * MIN_TITLE_SHARE);
  return Math.min(base, Math.max(floor, fit));
}
