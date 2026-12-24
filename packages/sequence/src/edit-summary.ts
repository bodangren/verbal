import { compileSequence, compiledDuration } from "./compile";
import { roundSeconds } from "./time";
import type { SequenceState } from "./types";

/** One second holds this many integer microseconds (spec D10). */
const MICROSECONDS = 1_000_000;

/** Rounds seconds to whole microseconds. */
function toMicroseconds(seconds: number): number {
  return Math.round(seconds * MICROSECONDS);
}

/** The cuts of a sequence: cut count, removed time and kept time, in seconds. */
export type EditTotals = {
  /** Maximal runs of removed items in display order. */
  cuts: number;
  /** Total length of the removed runs. */
  removedSeconds: number;
  /** Compiled timeline length, including gaps and generated clips. */
  keptSeconds: number;
};

/**
 * Summarises the cuts of one sequence state.
 *
 * Adjacent removed items form one run, including punch-in markers. Removed
 * lengths sum in whole microseconds. Kept time comes from the compiled
 * timeline.
 */
export function editSummary(state: SequenceState): EditTotals {
  let cuts = 0;
  let removedMicroseconds = 0;
  let inRemovedRun = false;
  for (const item of state.items) {
    if (item.kind !== "removed") {
      inRemovedRun = false;
      continue;
    }
    if (!inRemovedRun) {
      cuts += 1;
      inRemovedRun = true;
    }
    removedMicroseconds += toMicroseconds(item.outSeconds) - toMicroseconds(item.inSeconds);
  }
  return {
    cuts,
    removedSeconds: roundSeconds(removedMicroseconds / MICROSECONDS),
    keptSeconds: compiledDuration(compileSequence(state)),
  };
}
