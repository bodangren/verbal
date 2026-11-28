import { roundSeconds } from "./time";
import type { SourceWord } from "./types";

/** One second holds this many integer microseconds (spec D10). */
const MICROSECONDS = 1_000_000;

/** Rounds seconds to whole microseconds. */
const toMicro = (seconds: number): number => Math.round(seconds * MICROSECONDS);

/** Twice a word's midpoint in whole microseconds, so the .5 case stays exact. */
const midSum = (startUs: number, endUs: number): number => startUs + endUs;

const THAI = /\p{Script=Thai}/u;

/** True when `left` ends with Thai script and `right` starts with Thai script. */
function joinsWithoutSpace(left: string, right: string): boolean {
  return THAI.test([...left].at(-1) ?? "") && THAI.test([...right][0] ?? "");
}

/** One word while normalising: whole microseconds, mutable while it merges. */
type MicroWord = { id: string; text: string; startUs: number; endUs: number };

/**
 * Normalises transcript words for storage (spec "Word boundaries for
 * overlapping words"). Stable-sorts by start, then end. In start order, a word
 * whose midpoint is not at least one microsecond after the previous word's
 * midpoint merges into that previous word: the earlier id stays, the merged
 * word takes the smaller start and the larger end, and the texts join without
 * a space between two Thai texts and with one space otherwise. Times return as
 * seconds rounded to microseconds. The input is not changed.
 */
export function normalizeWords(words: readonly SourceWord[]): SourceWord[] {
  const sorted = [...words].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  );

  const merged: MicroWord[] = [];
  for (const word of sorted) {
    const startUs = toMicro(word.start);
    const endUs = toMicro(word.end);
    const previous = merged.at(-1);
    if (previous === undefined || midSum(startUs, endUs) - midSum(previous.startUs, previous.endUs) >= 2) {
      merged.push({ id: word.id, text: word.text, startUs, endUs });
      continue;
    }
    previous.startUs = Math.min(previous.startUs, startUs);
    previous.endUs = Math.max(previous.endUs, endUs);
    previous.text += joinsWithoutSpace(previous.text, word.text) ? word.text : ` ${word.text}`;
  }

  return merged.map((word) => ({
    id: word.id,
    text: word.text,
    start: roundSeconds(word.startUs / MICROSECONDS),
    end: roundSeconds(word.endUs / MICROSECONDS),
  }));
}

/**
 * True when `normalizeWords` returns the same words in the same order: the
 * words are in start order (then end order), every gap between neighbouring
 * midpoints is at least one microsecond, and every time is already whole
 * microseconds. Computes directly, without allocating.
 */
export function isNormalized(words: readonly SourceWord[]): boolean {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word.start !== roundSeconds(word.start) || word.end !== roundSeconds(word.end)) {
      return false;
    }
    const previous = words[index - 1];
    if (previous === undefined) continue;
    if (previous.start > word.start || (previous.start === word.start && previous.end > word.end)) {
      return false;
    }
    const gap = midSum(toMicro(word.start), toMicro(word.end)) - midSum(toMicro(previous.start), toMicro(previous.end));
    if (gap < 2) return false;
  }
  return true;
}
