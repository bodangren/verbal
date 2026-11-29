import {
  roundSeconds,
  type CardIdentity,
  type SequenceState,
  type Target,
} from "@verbal/sequence";
import type { BeatStatus } from "./align";
import type { Attempt, SourceRange } from "./attempts";
import type { BeatDecision, ChoiceReason } from "./choose";
import { keptExtent } from "./choose";
import { mergeRanges } from "./draft";
import { pauseRanges } from "./pauses";

const MICROS = 1_000_000;
const toMicro = (seconds: number): number => Math.round(seconds * MICROS);

/**
 * The plan inputs that cards need: one decision per beat and every attempt,
 * so a card can offer the attempts that the draft did not keep.
 */
export type CardPlan = {
  takeId: string;
  scriptRevision: string;
  beats: BeatDecision[];
  attempts: readonly Attempt[];
};

/** One stored Keep row, structurally the `review_decisions` row (spec D9). */
export type CardKeepRow = {
  takeId: string;
  scriptRevision: string;
  beatId: string;
  rangesFingerprint: string;
};

/** One carded Swap or Cut that the effective history still holds (spec D9). */
export type EffectiveCardOp = {
  kind: "cut" | "swap";
  card: CardIdentity;
};

/** One other usable attempt that the creator may swap to (spec D9). */
export type SwapOption = {
  /** The attempt's number, one-based, as the marker list numbers it. */
  attemptIndex: number;
  coverage: number;
  status: BeatStatus;
  /** The attempt's full extent in source seconds, for playback. */
  playback: { start: number; end: number };
  restore: Target[];
  cut: Target[];
};

/** The Cut choice: remove the beat's kept material (spec D9). */
export type CutOption = { targets: Target[] };

/** One review card, derived from stored data only (spec D9). */
export type Card = {
  id: CardIdentity;
  beatIndex: number;
  reasons: ChoiceReason[];
  open: boolean;
  closedBy: "keep" | "swap" | "cut" | null;
  /** The attempt that a Swap chose, from the effective history; null otherwise. */
  selectedAttempt: number | null;
  options: {
    keep: boolean;
    swap: SwapOption[];
    cut: CutOption | null;
  };
};

/**
 * The source ranges that carry one beat: every usable attempt's kept extent,
 * including the draft's chosen extent. A manual restoration of another attempt
 * is therefore part of the beat's material (spec D9, S5-A05).
 */
export function beatRanges(
  decision: BeatDecision,
  attempts: readonly Attempt[],
): SourceRange[] {
  const extents = attempts
    .filter((attempt) => attempt.beatId === decision.beatId && attempt.usable)
    .flatMap((attempt) => {
      const extent = keptExtent(attempt);
      return extent === null ? [] : [extent];
    });
  if (decision.kept !== null) extents.push(decision.kept);
  return mergeRanges(extents);
}

/**
 * A stable, order-independent text of the beat's kept source ranges in the
 * current state, at microsecond precision. No kept range gives `none`.
 */
export function rangesFingerprint(
  ranges: readonly SourceRange[],
  state: SequenceState,
): string {
  const kept = mergeRanges(
    ranges.flatMap((range) =>
      state.items.flatMap((item) => {
        if (item.kind !== "clip") return [];
        const start = Math.max(range.start, item.inSeconds);
        const end = Math.min(range.end, item.outSeconds);
        return toMicro(end) > toMicro(start) ? [{ start, end }] : [];
      }),
    ),
  );
  if (kept.length === 0) return "none";
  return kept.map((range) => `${toMicro(range.start)}-${toMicro(range.end)}`).join(",");
}

/** A canonical key for one target, after microsecond rounding and whole expansion. */
function targetKey(target: Target, state: SequenceState): string {
  const item = state.items.find((candidate) => candidate.id === target.itemId);
  if (item === undefined) return `${target.itemId}|missing`;
  if (!("inSeconds" in target)) {
    return item.kind === "gap"
      ? `${target.itemId}|gap`
      : `${target.itemId}|${toMicro(item.inSeconds)}|${toMicro(item.outSeconds)}`;
  }
  return `${target.itemId}|${toMicro(target.inSeconds)}|${toMicro(target.outSeconds)}`;
}

/**
 * True when two target lists name the same source ranges after microsecond
 * rounding and whole-target expansion. Order does not matter.
 */
export function sameTargets(
  left: readonly Target[],
  right: readonly Target[],
  state: SequenceState,
): boolean {
  if (left.length !== right.length) return false;
  const leftKeys = left.map((target) => targetKey(target, state)).sort();
  const rightKeys = right.map((target) => targetKey(target, state)).sort();
  return leftKeys.every((key, index) => key === rightKeys[index]);
}

/** The current clips that cover the ranges, as Cut targets. */
function keptTargets(ranges: readonly SourceRange[], state: SequenceState): Target[] {
  const targets: Target[] = [];
  for (const range of mergeRanges(ranges)) {
    for (const item of state.items) {
      if (item.kind !== "clip") continue;
      const start = Math.max(range.start, item.inSeconds);
      const end = Math.min(range.end, item.outSeconds);
      if (toMicro(end) > toMicro(start)) {
        targets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
      }
    }
  }
  return targets;
}

/** Removes the pause ranges from one extent, left to right. */
function subtractRanges(range: SourceRange, cuts: readonly SourceRange[]): SourceRange[] {
  const result: SourceRange[] = [];
  let cursor = range.start;
  for (const cut of mergeRanges(cuts)) {
    if (cut.end <= cursor) continue;
    if (cut.start > cursor) {
      result.push({ start: cursor, end: Math.min(cut.start, range.end) });
    }
    cursor = Math.max(cursor, cut.end);
    if (cursor >= range.end) break;
  }
  if (cursor < range.end) result.push({ start: cursor, end: range.end });
  return result.filter((piece) => toMicro(piece.end) > toMicro(piece.start));
}

/** Removes the cuts from every range, left to right. */
function subtractMany(
  ranges: readonly SourceRange[],
  cuts: readonly SourceRange[],
): SourceRange[] {
  return ranges.flatMap((range) => subtractRanges(range, cuts));
}

/**
 * The reasons of one beat (spec D9). The beat describes itself; `number` and
 * `name` come only from the attempt that plays now. A good attempt has no such
 * reason, so `two-good-attempts` never comes with them.
 */
function reasonsFor(
  decision: BeatDecision,
  attempts: readonly Attempt[],
): ChoiceReason[] {
  const usable = attempts.filter(
    (attempt) => attempt.beatId === decision.beatId && attempt.usable,
  );
  if (decision.attempt === null || usable.length === 0) return ["skipped"];
  const good = usable.filter((attempt) => attempt.alignment.status === "good");
  if (good.length >= 2) return ["two-good-attempts"];
  if (good.length === 1) return [];
  return ["no-good-attempt", ...(decision.attempt.alignment.reasons ?? [])];
}

/**
 * The current removed ranges that cover the selected material, as restore
 * targets. The selected material is an alternative's kept extent without its
 * D7 pause ranges.
 */
function restoreTargets(
  pieces: readonly SourceRange[],
  state: SequenceState,
): Target[] {
  const targets: Target[] = [];
  for (const piece of pieces) {
    for (const item of state.items) {
      if (item.kind !== "removed") continue;
      const start = Math.max(piece.start, item.inSeconds);
      const end = Math.min(piece.end, item.outSeconds);
      if (toMicro(end) > toMicro(start)) {
        targets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
      }
    }
  }
  return targets;
}

function sameCard(
  left: { takeId: string; scriptRevision: string; beatId: string },
  right: { takeId: string; scriptRevision: string; beatId: string },
): boolean {
  return (
    left.takeId === right.takeId &&
    left.scriptRevision === right.scriptRevision &&
    left.beatId === right.beatId
  );
}

/**
 * Turns a plan, the current state, the effective carded operations and the
 * Keep rows into the review cards of one take (spec D9).
 *
 * Only beats with a reason get a card, in beat order. A card is closed by the
 * latest effective Swap or Cut that carries it, or by a Keep row whose
 * fingerprint still matches the beat's kept ranges. A stale fingerprint leaves
 * the card open. Swap options are computed against the current state.
 */
export function deriveCards(input: {
  plan: CardPlan;
  state: SequenceState;
  effectiveCardOps: readonly EffectiveCardOp[];
  keepRows: readonly CardKeepRow[];
}): Card[] {
  const { plan, state, effectiveCardOps, keepRows } = input;
  const cards: Card[] = [];

  for (const decision of plan.beats) {
    const reasons = reasonsFor(decision, plan.attempts);
    if (reasons.length === 0) continue;
    const id: CardIdentity = {
      takeId: plan.takeId,
      scriptRevision: plan.scriptRevision,
      beatId: decision.beatId,
    };

    const carded = effectiveCardOps.filter((entry) => sameCard(entry.card, id));
    const closing = carded[carded.length - 1];
    let closedBy: Card["closedBy"] = closing?.kind ?? null;
    if (closedBy === null) {
      const fingerprint = rangesFingerprint(beatRanges(decision, plan.attempts), state);
      if (
        keepRows.some(
          (row) => sameCard(row, id) && row.rangesFingerprint === fingerprint,
        )
      ) {
        closedBy = "keep";
      }
    }
    const selectedAttempt =
      closing?.kind === "swap" ? closing.card.attemptIndex ?? null : null;

    const material = beatRanges(decision, plan.attempts);
    const cutTargets = keptTargets(material, state);
    const chosen = decision.attempt?.attempt;
    const swap = plan.attempts
      .filter(
        (attempt) =>
          attempt.beatId === decision.beatId &&
          attempt.usable &&
          attempt.attempt !== chosen,
      )
      .flatMap((attempt): SwapOption[] => {
        const extent = keptExtent(attempt);
        // An alternative without a kept extent would restore nothing and cut
        // every kept range of the beat, so it is not a Swap (S5-B01).
        if (extent === null) return [];
        // The selected material is the extent without its D7 pauses. The cut
        // removes the rest of the beat's material, including a pause inside
        // the extent that a manual edit restored (S5-B02).
        const selected = subtractRanges(extent, pauseRanges(attempt.words, [extent]));
        if (selected.length === 0) return [];
        const restore = restoreTargets(selected, state);
        const cut = keptTargets(subtractMany(material, selected), state);
        if (restore.length === 0 && cut.length === 0) return [];
        return [{
          attemptIndex: attempt.attempt,
          coverage: attempt.alignment.coverage,
          status: attempt.alignment.status,
          playback: {
            start: roundSeconds(attempt.start),
            end: roundSeconds(attempt.end),
          },
          restore,
          cut,
        }];
      })
      .sort((left, right) => left.attemptIndex - right.attemptIndex);

    cards.push({
      id,
      beatIndex: decision.beatIndex,
      reasons,
      open: closedBy === null,
      closedBy,
      selectedAttempt,
      options: {
        keep: true,
        swap,
        cut: cutTargets.length === 0 ? null : { targets: cutTargets },
      },
    });
  }

  return cards;
}
