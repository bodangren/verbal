import { type CutOperation, roundSeconds, type SequenceState, type Target } from "@verbal/sequence";
import { type BuildAttemptsInput, buildAttempts, type SourceRange } from "./attempts";
import { type BeatDecision, chooseAttempts } from "./choose";
import { pauseRanges } from "./pauses";

/** The draft of one take, in source seconds (spec D8). */
export type DraftPlan = {
  beats: BeatDecision[];
  /** Everything outside the kept extents: rejected attempts and silence. */
  attemptRanges: SourceRange[];
  /** The trimmed pauses inside the kept extents. */
  pauseRanges: SourceRange[];
};

/** One cut operation that a draft step applies, with its id and undo label. */
export type DraftStepOperation = { opId: string; op: CutOperation; label: string };

/** Builds a draft step against the state it runs on. Null when nothing is left to cut. */
export type DraftStepBuilder = (state: SequenceState) => DraftStepOperation | null;

/**
 * Sorts, rounds and joins the ranges that touch or overlap.
 *
 * Empty ranges are dropped after rounding to whole microseconds.
 */
export function mergeRanges(ranges: readonly SourceRange[]): SourceRange[] {
  const sorted = ranges
    .map((range) => ({ start: roundSeconds(range.start), end: roundSeconds(range.end) }))
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start);

  const merged: SourceRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** The gaps of `[0, duration]` that the kept ranges do not cover. */
function complement(kept: readonly SourceRange[], duration: number): SourceRange[] {
  const gaps: SourceRange[] = [];
  let cursor = 0;
  for (const range of mergeRanges(kept)) {
    if (range.start > cursor) {
      gaps.push({ start: cursor, end: range.start });
    }
    cursor = Math.max(cursor, range.end);
  }
  if (cursor < duration) {
    gaps.push({ start: cursor, end: duration });
  }
  return mergeRanges(gaps);
}

/**
 * Plans the draft of one take in source seconds (spec D5 to D8).
 *
 * The plan has no sequence operation. The step builders turn its ranges into
 * cut targets against a sequence state. An unmarked take aligns its complete
 * transcript in one pass, so `alignTake` refuses a take above the NFR5 limit with
 * its one-sentence error.
 */
export function planDraft(input: BuildAttemptsInput): DraftPlan {
  const beats = chooseAttempts(input.beats, buildAttempts(input));
  const kept = beats.flatMap((decision) => (decision.kept === null ? [] : [decision.kept]));

  return {
    beats,
    attemptRanges: complement(kept, input.sourceSeconds),
    pauseRanges: mergeRanges(pauseRanges(input.words, kept)),
  };
}

/** Maps source ranges to cut targets on the clips of a state. Null when no clip changes. */
function cutStep(opId: string, label: string, ranges: readonly SourceRange[]): DraftStepBuilder {
  const merged = mergeRanges(ranges);

  return (state) => {
    const targets: Target[] = [];
    for (const range of merged) {
      for (const item of state.items) {
        if (item.kind !== "clip") {
          continue;
        }
        const start = Math.max(range.start, item.inSeconds);
        const end = Math.min(range.end, item.outSeconds);
        if (end > start) {
          targets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
        }
      }
    }

    if (targets.length === 0) {
      return null;
    }
    return { opId, op: { kind: "cut", targets }, label };
  };
}

/** The attempt cut: every stretch outside the kept extents (spec D8). */
export function attemptCutStep(takeId: string, ranges: readonly SourceRange[]): DraftStepBuilder {
  return cutStep(`draft:${takeId}:attempts`, "draft attempts", ranges);
}

/** The pause cut: every trimmed pause, resolved against the state after the attempt cut (spec D8). */
export function pauseCutStep(takeId: string, ranges: readonly SourceRange[]): DraftStepBuilder {
  return cutStep(`draft:${takeId}:pauses`, "draft pauses", ranges);
}
