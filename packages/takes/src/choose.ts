import { roundSeconds } from "@verbal/sequence";
import type { Attempt, SourceRange } from "./attempts";
import type { Beat } from "./beats";

/** Speech kept before the first word and after the last word of an attempt (spec D5). */
export const KEPT_PADDING_SECONDS = 0.15;

/** Why a beat needs a review card (spec D9). */
export type ChoiceReason = "no-good-attempt" | "number" | "name" | "two-good-attempts" | "skipped";

/** The attempt that the draft keeps for one beat (spec D5). */
export type BeatDecision = {
  beatId: string;
  beatIndex: number;
  /** The kept attempt, or null when the beat has no usable attempt. */
  attempt: Attempt | null;
  /** The source span that the draft keeps for the beat, or null. */
  kept: SourceRange | null;
  /** Card reasons. Empty when the beat has one clear good attempt. */
  reasons: ChoiceReason[];
};

/**
 * The kept extent of one attempt, in source seconds (spec D5).
 *
 * It runs from the first aligned word minus 0.15 s to the last aligned word
 * plus 0.15 s, clamped to the bounds of the attempt. Returns null when the
 * attempt has no aligned speech.
 */
export function keptExtent(attempt: Attempt): SourceRange | null {
  const { alignment, bounds } = attempt;
  if (!attempt.usable || alignment.startSeconds === null || alignment.endSeconds === null) {
    return null;
  }

  const start = Math.max(bounds.start, alignment.startSeconds - KEPT_PADDING_SECONDS);
  const end = Math.min(bounds.end, alignment.endSeconds + KEPT_PADDING_SECONDS);
  if (end <= start) {
    return null;
  }
  return { start: roundSeconds(start), end: roundSeconds(end) };
}

/** The attempt with the highest coverage. A tie goes to the latest attempt. */
function highestCoverage(attempts: readonly Attempt[]): Attempt {
  let best = attempts[0]!;
  for (const attempt of attempts.slice(1)) {
    if (attempt.alignment.coverage >= best.alignment.coverage) {
      best = attempt;
    }
  }
  return best;
}

/**
 * Chooses one attempt per beat (spec D5 and D9).
 *
 * The last usable `good` attempt wins. Without a good attempt, the usable
 * attempt with the highest coverage wins and the beat raises a card. A beat
 * without a usable attempt is skipped and raises a card.
 */
export function chooseAttempts(beats: readonly Beat[], attempts: readonly Attempt[]): BeatDecision[] {
  return beats.map((beat, beatIndex) => {
    const skipped: BeatDecision = { beatId: beat.id, beatIndex, attempt: null, kept: null, reasons: ["skipped"] };
    const usable = attempts.filter((attempt) => attempt.beatId === beat.id && attempt.usable);

    if (usable.length === 0) {
      return skipped;
    }

    const good = usable.filter((attempt) => attempt.alignment.status === "good");
    const chosen = good.length > 0 ? good[good.length - 1]! : highestCoverage(usable);
    const kept = keptExtent(chosen);
    // A chosen attempt with no kept span would cut the whole beat without a card.
    if (kept === null) {
      return skipped;
    }

    const reasons: ChoiceReason[] =
      good.length === 0
        ? ["no-good-attempt", ...(chosen.alignment.reasons ?? [])]
        : good.length >= 2
          ? ["two-good-attempts"]
          : [];
    return { beatId: beat.id, beatIndex, attempt: chosen, kept, reasons };
  });
}
