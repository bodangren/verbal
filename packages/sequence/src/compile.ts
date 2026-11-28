import { EPSILON, roundSeconds } from "./time";
import type { CompiledItem, SequenceState } from "./types";

/** Length of a compiled item in sequence seconds. */
function itemDuration(item: CompiledItem): number {
  return item.kind === "video" ? item.endSeconds - item.startSeconds : item.durationSeconds;
}

/**
 * Compiles a sequence state into the ordered export timeline.
 *
 * Each clip becomes a video item with its source range; each gap becomes a
 * silence item. The output infers nothing from word times. Two consecutive
 * video items merge when the second starts where the first ends (within
 * `EPSILON`); consecutive silences merge into one. Items shorter than
 * `EPSILON` drop out.
 */
export function compileSequence(state: SequenceState): CompiledItem[] {
  const items: CompiledItem[] = [];
  for (const entry of state.items) {
    const next: CompiledItem | undefined =
      entry.kind === "clip"
        ? entry.outSeconds - entry.inSeconds < EPSILON
          ? undefined
          : { kind: "video", startSeconds: entry.inSeconds, endSeconds: entry.outSeconds }
        : entry.seconds < EPSILON
          ? undefined
          : { kind: "silence", durationSeconds: entry.seconds };
    if (next === undefined) {
      continue;
    }
    const last = items[items.length - 1];
    if (last !== undefined && last.kind === "video" && next.kind === "video") {
      if (Math.abs(next.startSeconds - last.endSeconds) <= EPSILON) {
        last.endSeconds = Math.max(last.endSeconds, next.endSeconds);
        continue;
      }
    }
    if (last !== undefined && last.kind === "silence" && next.kind === "silence") {
      last.durationSeconds = roundSeconds(last.durationSeconds + next.durationSeconds);
      continue;
    }
    items.push(next);
  }
  return items;
}

/**
 * Sums the compiled timeline length in sequence seconds, rounded to
 * microseconds (spec D10).
 */
export function compiledDuration(items: readonly CompiledItem[]): number {
  return roundSeconds(items.reduce((sum, item) => sum + itemDuration(item), 0));
}

/**
 * Maps each compiled item to its frame range at the given fps.
 *
 * Each cumulative sequence-time boundary rounds to the nearest frame, so item
 * k covers `[rounded boundary k, rounded boundary k + 1)`. The total error
 * stays below one frame for any item count. An item whose two boundaries
 * round to the same frame keeps `startFrame === endFrame`; the caller drops
 * it. Throws when fps is not finite or not above zero.
 */
export function frameBoundaries(
  items: readonly CompiledItem[],
  fps: number,
): { startFrame: number; endFrame: number }[] {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("fps must be finite and above zero.");
  }
  const bounds: { startFrame: number; endFrame: number }[] = [];
  let elapsed = 0;
  let startFrame = 0;
  for (const item of items) {
    elapsed += itemDuration(item);
    const endFrame = Math.round(elapsed * fps);
    bounds.push({ startFrame, endFrame });
    startFrame = endFrame;
  }
  return bounds;
}
