import {
  checkPassage,
  roundSeconds,
  type CardIdentity,
  type PassageRange,
  type SequenceState,
  type Target,
} from "@verbal/sequence";
import {
  alignScriptTokens,
  type ScriptTokenMap,
  type TakeWord,
} from "./align";
import type { BeatStatus } from "./align";
import type { Attempt, SourceRange } from "./attempts";
import type { BeatDecision, ChoiceReason } from "./choose";
import { keptExtent } from "./choose";
import { mergeRanges } from "./draft";
import { extractNames, numberSpans } from "./numbers";
import { pauseRanges } from "./pauses";
import { tokenize } from "./tokens";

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

/** One carded Swap, Cut or punch-in that the effective history still holds (spec D9, D14). */
export type EffectiveCardOp = {
  kind: "cut" | "swap" | "punchIn";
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
  closedBy: "keep" | "swap" | "cut" | "punchIn" | null;
  /** The attempt that a Swap chose, from the effective history; null otherwise. */
  selectedAttempt: number | null;
  options: {
    keep: boolean;
    swap: SwapOption[];
    cut: CutOption | null;
  };
  /** The "Fix with my voice" action: absent, disabled, or ready with its passage. */
  fix: FixOffer;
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
 * One replaceable error span of a beat, in take-word order.
 */
export type FixSpan = {
  kind: "number" | "name";
  takeWordIds: string[];
  startSeconds: number;
  endSeconds: number;
  /** The script text of the span; the panel starts the correct-text field with it. */
  text: string;
};

/** An error with no spoken words. */
export type FixGap = { kind: "number" | "name" };

/**
 * The Fix action of one card: absent, disabled with a reason, or ready with
 * the passage to replace and its script text.
 */
export type FixOffer =
  | { kind: "off" }
  | { kind: "disabled"; reason: string }
  | {
      kind: "ready";
      targets: Target[];
      text: string;
      span: { startSeconds: number; endSeconds: number; takeWordIds: string[] };
    };

/** The sentence when more than one usable attempt keeps material in the state. */
export const FIX_AMBIGUOUS_ATTEMPT_MESSAGE =
  "This beat plays more than one attempt. Keep one attempt before you fix a word.";

/** The sentence when two or more separate error spans remain. */
export const FIX_SEPARATE_ERRORS_MESSAGE =
  "This beat has more than one separate error. Fix them manually or re-record the beat.";

/** The sentence when the wrong number has no spoken passage. */
export const FIX_NUMBER_GAP_MESSAGE =
  "The wrong number has no spoken passage. Cut or re-record the beat.";

/** The sentence when a name is missing or ambiguous. */
export const FIX_NAME_GAP_MESSAGE =
  "The name is missing or ambiguous, so there is no unique passage to replace.";

/** The sentence when one span runs longer than 25 words or 10 s of source. */
export const FIX_SPAN_TOO_LONG_MESSAGE =
  "This error spans more than 25 words or 10 s of source. Fix it manually or re-record the beat.";

/** A beat span stays an offer at or under this word count and duration. */
export const FIX_MAX_SPAN_WORDS = 25;
export const FIX_MAX_SPAN_SECONDS = 10;

const THAI_SCRIPT = /\p{Script=Thai}/u;

/** Joins script tokens, keeping Thai script unspaced. */
function joinScriptTokens(tokens: readonly { text: string; separator?: string }[]): string {
  return tokens.reduce((joined, token, index) => {
    if (index === 0) return token.text;
    const previous = tokens[index - 1]!;
    const separator =
      token.separator ??
      (THAI_SCRIPT.test(previous.text.slice(-1)) && THAI_SCRIPT.test(token.text.slice(0, 1))
        ? ""
        : " ");
    return `${joined}${separator}${token.text}`;
  }, "");
}

type TokenRun = {
  tokenIndexes: number[];
  matched: boolean;
  takeWordIds: string[];
};

/** Groups consecutive token-map entries with the same match and take words. */
function tokenRuns(map: ScriptTokenMap): TokenRun[] {
  const runs: TokenRun[] = [];
  let key: string | null = null;
  for (const [tokenIndex, step] of map.entries()) {
    const next = `${step.matched ? 1 : 0}|${step.takeWordIds.join(" ")}`;
    const last = runs[runs.length - 1];
    if (last !== undefined && key === next) {
      last.tokenIndexes.push(tokenIndex);
      continue;
    }
    key = next;
    runs.push({
      tokenIndexes: [tokenIndex],
      matched: step.matched,
      takeWordIds: [...step.takeWordIds],
    });
  }
  return runs;
}

/**
 * Collects every candidate error span of one beat (spec D14): each unmatched
 * script number expression with its take span, and each unique name
 * substitution. A number expression whose take words are missing is a number
 * gap; a missing or repeated name is a name gap. Only the reasons the caller
 * names are collected.
 */
export function fixSpansForBeat(input: {
  beatText: string;
  language?: string;
  words: readonly TakeWord[];
  reasons: readonly ChoiceReason[];
}): { spans: FixSpan[]; gaps: FixGap[] } {
  const { beatText, language, words, reasons } = input;
  const spans: FixSpan[] = [];
  const gaps: FixGap[] = [];
  if (!reasons.includes("number") && !reasons.includes("name")) return { spans, gaps };
  const tokens = tokenize(beatText, language);
  if (tokens.length === 0 || words.length === 0) return { spans, gaps };
  const map =
    alignScriptTokens([{ id: "beat", text: beatText }], words, language === undefined ? {} : { language })[0] ?? [];
  const runs = tokenRuns(map);
  const indexOfWord = new Map<string, number>();
  words.forEach((word, index) => {
    const id = word.id ?? String(index);
    if (!indexOfWord.has(id)) indexOfWord.set(id, index);
  });
  const orderedIds = (takeWordIds: readonly string[]): string[] => {
    const ordered = takeWordIds
      .map((id) => ({ id, index: indexOfWord.get(id) ?? -1 }))
      .filter((entry) => entry.index >= 0)
      .sort((a, b) => a.index - b.index);
    return [...new Set(ordered.map((entry) => entry.id))];
  };
  const spanOf = (
    kind: "number" | "name",
    takeWordIds: readonly string[],
    scriptTokens: { text: string; separator?: string }[],
  ): void => {
    const ordered = orderedIds(takeWordIds);
    if (ordered.length === 0) {
      gaps.push({ kind });
      return;
    }
    const first = words[indexOfWord.get(ordered[0]!)!]!;
    const last = words[indexOfWord.get(ordered[ordered.length - 1]!)!]!;
    spans.push({
      kind,
      takeWordIds: ordered,
      startSeconds: first.start,
      endSeconds: last.end,
      text: joinScriptTokens(scriptTokens),
    });
  };

  const numberToken = new Set<number>();
  if (reasons.includes("number")) {
    for (const span of numberSpans(tokens)) {
      for (let token = span.start; token < span.end; token += 1) numberToken.add(token);
    }
    for (const span of numberSpans(tokens)) {
      const overlapping = runs.filter((run) =>
        run.tokenIndexes.some((token) => token >= span.start && token < span.end),
      );
      if (overlapping.every((run) => run.matched)) continue;
      const scriptTokens = tokens
        .slice(span.start, span.end)
        .map((token) => ({ text: token.text, separator: token.separator }));
      spanOf("number", overlapping.flatMap((run) => run.takeWordIds), scriptTokens);
    }
  }

  if (reasons.includes("name") && language !== "th") {
    const nameNorms = new Set(extractNames(beatText, language));
    const nameToken = new Set<number>();
    tokens.forEach((token, index) => {
      if (nameNorms.has(token.norm)) nameToken.add(index);
    });
    const scriptNormCounts = new Map<string, number>();
    for (const token of tokens) {
      scriptNormCounts.set(token.norm, (scriptNormCounts.get(token.norm) ?? 0) + 1);
    }
    const namePieceTokens: number[][] = [];
    for (const run of runs) {
      if (run.matched || run.tokenIndexes.every((token) => !nameToken.has(token))) continue;
      const scriptTokens = run.tokenIndexes.map((token) => {
        const entry = tokens[token]!;
        return { text: entry.text, separator: entry.separator };
      });
      namePieceTokens.push([...run.tokenIndexes]);
      if (run.takeWordIds.length === 0) {
        gaps.push({ kind: "name" });
        continue;
      }
      spanOf("name", run.takeWordIds, scriptTokens);
    }
    // A repeated name has no unique span: when every name error ties to a
    // name that occurs more than once in the beat, the pieces collapse into
    // one ambiguity instead of counting as separate errors.
    const onlyNames =
      spans.every((span) => span.kind === "name") && gaps.every((gap) => gap.kind === "name");
    if (
      onlyNames &&
      namePieceTokens.length > 0 &&
      namePieceTokens.every(
        (piece) =>
          piece.length > 0 &&
          piece.every((token) => (scriptNormCounts.get(tokens[token]!.norm) ?? 0) > 1),
      )
    ) {
      for (let index = spans.length - 1; index >= 0; index -= 1) {
        if (spans[index]!.kind === "name") spans.splice(index, 1);
      }
      for (let index = gaps.length - 1; index >= 0; index -= 1) {
        if (gaps[index]!.kind === "name") gaps.splice(index, 1);
      }
      gaps.push({ kind: "name" });
    }
  }

  return { spans, gaps };
}

/**
 * Decides the Fix action for one card with number or name reasons (spec D14).
 * Exactly one unique short span offers the action; anything else disables it
 * with a reason or leaves it absent.
 */
export function decideFixOffer(input: {
  spans: readonly FixSpan[];
  gaps: readonly FixGap[];
  attemptWordIds: readonly string[];
  playingAttempts: number;
}): FixOffer {
  const { spans, gaps, attemptWordIds, playingAttempts } = input;
  if (playingAttempts > 1) {
    return { kind: "disabled", reason: FIX_AMBIGUOUS_ATTEMPT_MESSAGE };
  }
  if (spans.length === 0 && gaps.length === 0) return { kind: "off" };
  const errors = spans.length + gaps.length;
  if (errors !== 1) {
    return { kind: "disabled", reason: FIX_SEPARATE_ERRORS_MESSAGE };
  }
  if (gaps.length === 1) {
    const gap = gaps[0]!;
    return {
      kind: "disabled",
      reason: gap.kind === "number" ? FIX_NUMBER_GAP_MESSAGE : FIX_NAME_GAP_MESSAGE,
    };
  }
  const span = spans[0]!;
  if (
    span.takeWordIds.length > FIX_MAX_SPAN_WORDS ||
    toMicro(span.endSeconds) - toMicro(span.startSeconds) > FIX_MAX_SPAN_SECONDS * MICROS
  ) {
    return { kind: "disabled", reason: FIX_SPAN_TOO_LONG_MESSAGE };
  }
  if (
    attemptWordIds.length > 0 &&
    span.takeWordIds.length >= attemptWordIds.length &&
    span.takeWordIds.every((id) => attemptWordIds.includes(id))
  ) {
    return { kind: "off" };
  }
  return {
    kind: "ready",
    targets: [],
    text: span.text,
    span: {
      startSeconds: span.startSeconds,
      endSeconds: span.endSeconds,
      takeWordIds: [...span.takeWordIds],
    },
  };
}

/** A punch-in target with its source range. */
type RangedTarget = { itemId: string; inSeconds: number; outSeconds: number };

/** True when a target names a source range, rather than a whole item. */
function isRangedTarget(target: Target): target is RangedTarget {
  return "inSeconds" in target;
}

/**
 * Resolves Fix targets to their clips for the passage check. A target
 * without a range names a whole item, which a punch-in cannot replace (spec
 * D9 names source ranges); the derivation then offers no Fix.
 * @returns The ranges in state order, or null when a target is unresolvable.
 */
export function toPassageRanges(
  state: SequenceState,
  targets: readonly Target[],
): PassageRange[] | null {
  const indexById = new Map(state.items.map((item, index) => [item.id, index]));
  const ordered: PassageRange[] = [];
  for (const target of targets) {
    if (!isRangedTarget(target)) return null;
    const itemIndex = indexById.get(target.itemId);
    const item = itemIndex === undefined ? undefined : state.items[itemIndex];
    if (itemIndex === undefined || item === undefined || item.kind !== "clip") return null;
    ordered.push({
      itemId: target.itemId,
      itemIndex,
      itemFrom: toMicro(item.inSeconds),
      itemTo: toMicro(item.outSeconds),
      from: toMicro(target.inSeconds),
      to: toMicro(target.outSeconds),
    });
  }
  return ordered.sort((left, right) => left.itemIndex - right.itemIndex || left.from - right.from);
}

/**
 * Derives the Fix action of one beat from stored data only: the span rules of
 * `fixSpansForBeat`, the ambiguity and size rules of `decideFixOffer`, and the
 * current clips for targets.
 *
 * The source is the one usable attempt that still plays in the current state,
 * never the beat's original choice: a manual restore and cut can change the
 * playing attempt without a card operation. The complete error span must keep
 * whole words (every span word is fully kept or fully removed) and the
 * derived targets must form one passage; a partially cut span leaves no
 * action. A span with no kept material leaves no targets and the action stays
 * absent.
 */
export function deriveFixTarget(input: {
  beatText: string;
  language?: string;
  attempts: readonly Attempt[];
  beatId: string;
  state: SequenceState;
}): FixOffer {
  const { beatText, language, attempts, beatId, state } = input;
  const candidates = attempts.filter((attempt) => attempt.beatId === beatId && attempt.usable);
  const playing = candidates.filter((attempt) => {
    const extent = keptExtent(attempt);
    if (extent === null) return false;
    return state.items.some(
      (item) =>
        item.kind === "clip" &&
        toMicro(item.inSeconds) < toMicro(extent.end) &&
        toMicro(extent.start) < toMicro(item.outSeconds),
    );
  });
  // The Fix replaces what the attempt that plays now says. Several playing
  // attempts disable the action before any span is chosen, so an ambiguous
  // beat never omits the required sentence.
  if (playing.length > 1) {
    return { kind: "disabled", reason: FIX_AMBIGUOUS_ATTEMPT_MESSAGE };
  }
  // Both error categories are collected for the playing attempt: the card
  // may name one reason while the attempt that plays now carries another.
  const source = (playing.length === 1 ? playing[0] : candidates[0])?.words ?? [];
  const wordIds = source.map((word, index) => word.id ?? String(index));
  const { spans, gaps } = fixSpansForBeat({
    beatText,
    language,
    words: source,
    reasons: ["number", "name"],
  });
  const offer = decideFixOffer({ spans, gaps, attemptWordIds: wordIds, playingAttempts: playing.length });
  if (offer.kind !== "ready") return offer;
  const targets: Target[] = [];
  for (const item of state.items) {
    if (item.kind !== "clip") continue;
    const start = Math.max(offer.span.startSeconds, item.inSeconds);
    const end = Math.min(offer.span.endSeconds, item.outSeconds);
    if (toMicro(end) > toMicro(start)) {
      targets.push({ itemId: item.id, inSeconds: start, outSeconds: end });
    }
  }
  if (targets.length === 0) return { kind: "off" };
  const byId = new Map<string, TakeWord>();
  source.forEach((word, index) => {
    byId.set(word.id ?? String(index), word);
  });
  for (const id of offer.span.takeWordIds) {
    const word = byId.get(id);
    if (word === undefined) return { kind: "off" };
    const kept = state.items.some(
      (item) =>
        item.kind === "clip" &&
        toMicro(item.inSeconds) <= toMicro(word.start) &&
        toMicro(word.end) <= toMicro(item.outSeconds),
    );
    const removed = state.items.some(
      (item) =>
        item.kind === "removed" &&
        toMicro(item.inSeconds) <= toMicro(word.start) &&
        toMicro(word.end) <= toMicro(item.outSeconds),
    );
    if (!kept && !removed) return { kind: "off" };
  }
  const ordered = toPassageRanges(state, targets);
  if (ordered === null || checkPassage(state, ordered) !== null) return { kind: "off" };
  return { ...offer, targets };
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
  /** Beat texts and language for the Fix derivation; without it the action stays absent. */
  fixContext?: { beatTexts: ReadonlyMap<string, string>; language: "th" | "en" };
}): Card[] {
  const { plan, state, effectiveCardOps, keepRows, fixContext } = input;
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
      fix: fixOfferFor(decision, reasons, plan, state, closedBy === null, fixContext),
    });
  }

  return cards;
}

/** The Fix action of one open card, from stored data only (spec D14). */
function fixOfferFor(
  decision: BeatDecision,
  reasons: ChoiceReason[],
  plan: CardPlan,
  state: SequenceState,
  open: boolean,
  fixContext: { beatTexts: ReadonlyMap<string, string>; language: "th" | "en" } | undefined,
): FixOffer {
  if (!open || fixContext === undefined) return { kind: "off" };
  if (!reasons.includes("number") && !reasons.includes("name")) return { kind: "off" };
  const beatText = fixContext.beatTexts.get(decision.beatId);
  if (beatText === undefined) return { kind: "off" };
  return deriveFixTarget({
    beatText,
    language: fixContext.language,
    attempts: plan.attempts,
    beatId: decision.beatId,
    state,
  });
}
