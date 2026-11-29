import { roundSeconds } from "./time";
import type { CompiledItem, SequenceState } from "./types";

/** One second holds this many integer microseconds (spec D10). */
export const SEQUENCE_MICROSECONDS = 1_000_000;

/** Rounds seconds to whole microseconds, so sums lose no precision. */
function toMicroseconds(value: number): number {
  return Math.round(value * SEQUENCE_MICROSECONDS);
}

/** Length of a compiled item in whole microseconds. */
function itemMicroseconds(item: CompiledItem): number {
  return item.kind === "video"
    ? toMicroseconds(item.endSeconds) - toMicroseconds(item.startSeconds)
    : toMicroseconds(item.durationSeconds);
}

/**
 * Compiles a sequence state into the ordered export timeline.
 *
 * Each clip becomes a video item with its source range; each gap becomes a
 * silence item; each removed range compiles to nothing. The output infers
 * nothing from word times. Two consecutive video items merge when the second
 * starts where the first ends, even across a skipped removed range, when the
 * two clips' source ranges touch. Consecutive silences merge into one. All
 * compares and sums run in whole microseconds, so two distinct microsecond
 * values never touch. Only zero-length items (zero after rounding) drop out;
 * a 1 µs clip is valid.
 */
export function compileSequence(state: SequenceState): CompiledItem[] {
  const items: CompiledItem[] = [];
  let lastEndUs = 0;
  for (const entry of state.items) {
    if (entry.kind === "removed") {
      continue;
    }
    if (entry.kind === "clip") {
      const startUs = toMicroseconds(entry.inSeconds);
      const endUs = toMicroseconds(entry.outSeconds);
      if (endUs - startUs < 1) {
        continue;
      }
      const last = items[items.length - 1];
      if (last !== undefined && last.kind === "video" && startUs === lastEndUs) {
        last.endSeconds = Math.max(last.endSeconds, endUs / SEQUENCE_MICROSECONDS);
        lastEndUs = toMicroseconds(last.endSeconds);
        continue;
      }
      items.push({ kind: "video", startSeconds: startUs / SEQUENCE_MICROSECONDS, endSeconds: endUs / SEQUENCE_MICROSECONDS });
      lastEndUs = endUs;
      continue;
    }
    const us = toMicroseconds(entry.seconds);
    if (us < 1) {
      continue;
    }
    const last = items[items.length - 1];
    if (last !== undefined && last.kind === "silence") {
      last.durationSeconds = (toMicroseconds(last.durationSeconds) + us) / SEQUENCE_MICROSECONDS;
      continue;
    }
    items.push({ kind: "silence", durationSeconds: us / SEQUENCE_MICROSECONDS });
  }
  return items;
}

/**
 * Sums the compiled timeline length in sequence seconds, rounded to
 * microseconds (spec D10). The sum runs in whole microseconds.
 */
export function compiledDuration(items: readonly CompiledItem[]): number {
  const totalUs = items.reduce((sum, item) => sum + itemMicroseconds(item), 0);
  return roundSeconds(totalUs / SEQUENCE_MICROSECONDS);
}

/**
 * Maps each compiled item to its frame range at the given fps.
 *
 * Each cumulative sequence-time boundary rounds to the nearest frame, so item
 * k covers `[rounded boundary k, rounded boundary k + 1)`. The boundaries
 * accumulate in whole microseconds, so the total error stays below one frame
 * for any item count. An item whose two boundaries round to the same frame
 * keeps `startFrame === endFrame`; the caller drops it. Throws when fps is
 * not finite or not above zero.
 */
export function frameBoundaries(
  items: readonly CompiledItem[],
  fps: number,
): { startFrame: number; endFrame: number }[] {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("fps must be finite and above zero.");
  }
  const bounds: { startFrame: number; endFrame: number }[] = [];
  let elapsedUs = 0;
  let startFrame = 0;
  for (const item of items) {
    elapsedUs += itemMicroseconds(item);
    const endFrame = Math.round((elapsedUs * fps) / SEQUENCE_MICROSECONDS);
    bounds.push({ startFrame, endFrame });
    startFrame = endFrame;
  }
  return bounds;
}
