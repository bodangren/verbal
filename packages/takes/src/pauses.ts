import { roundSeconds, SEQUENCE_MICROSECONDS } from "@verbal/sequence";
import type { TakeWord } from "./align";
import type { SourceRange } from "./attempts";

/** A word gap longer than this is trimmed (spec D7). */
export const PAUSE_THRESHOLD_SECONDS = 0.6;

/** Speech kept at each edge of a trimmed pause (spec D7). */
export const PAUSE_EDGE_SECONDS = 0.15;

/**
 * The pause cuts inside the kept extents, in source seconds (spec D7).
 *
 * A gap between two words that both lie in one kept extent is trimmed when it
 * is longer than the threshold. The cut keeps the edge seconds on each side.
 * A cut that would touch any word is dropped.
 */
export function pauseRanges(words: readonly TakeWord[], kept: readonly SourceRange[]): SourceRange[] {
  const thresholdUs = Math.round(PAUSE_THRESHOLD_SECONDS * SEQUENCE_MICROSECONDS);
  const ranges: SourceRange[] = [];

  for (const extent of kept) {
    const inside = words
      .filter((item) => item.start >= extent.start && item.end <= extent.end)
      .sort((a, b) => a.start - b.start);

    for (let index = 1; index < inside.length; index += 1) {
      const before = inside[index - 1]!;
      const after = inside[index]!;
      const gapUs = Math.round((after.start - before.end) * SEQUENCE_MICROSECONDS);
      if (gapUs <= thresholdUs) {
        continue;
      }

      const start = roundSeconds(before.end + PAUSE_EDGE_SECONDS);
      const end = roundSeconds(after.start - PAUSE_EDGE_SECONDS);
      if (end <= start || words.some((item) => item.start < end && start < item.end)) {
        continue;
      }
      ranges.push({ start, end });
    }
  }

  return ranges;
}
