import { type BeatAlignment, alignTake, type TakeWord } from "./align";
import type { Beat } from "./beats";

/** A span of source seconds, `start < end`. */
export type SourceRange = { start: number; end: number };

/** A half-open attempt interval that one marker starts (spec D2). */
export type MarkedInterval = { beatId: string; attempt: number; start: number; end: number };

export type BuildAttemptsInput = (
  | { intervals: readonly MarkedInterval[]; unmarked?: undefined }
  | { unmarked: true; intervals?: undefined }
) & {
  beats: readonly Beat[];
  words: readonly TakeWord[];
  /** Length of the normalized source in seconds. */
  sourceSeconds: number;
  language?: string;
};

/** One attempt of a beat, with its own alignment (spec D5). */
export type Attempt = {
  beatId: string;
  beatIndex: number;
  /** One-based attempt number. An unmarked take has one attempt per beat, numbered 1. */
  attempt: number;
  /** Marked: the interval start. Unmarked: the first aligned word start, or 0 when unusable. */
  start: number;
  /** Marked: the interval end. Unmarked: the last aligned word end, or 0 when unusable. */
  end: number;
  /** The span a kept extent stays inside (spec D5, clamping). */
  bounds: SourceRange;
  words: TakeWord[];
  /** False when the attempt has no words. */
  usable: boolean;
  alignment: BeatAlignment;
};

function beatIndexOf(beats: readonly Beat[], beatId: string): number {
  const index = beats.findIndex((beat) => beat.id === beatId);
  if (index < 0) {
    throw new Error(`The interval names an unknown beat ${beatId}.`);
  }
  return index;
}

/** Aligns one attempt with its beat, and keeps the beat index of the script. */
function alignAttempt(
  beat: Beat,
  beatIndex: number,
  words: TakeWord[],
  language: string | undefined,
): BeatAlignment {
  const [result] = alignTake([beat], words, { language }).beats;
  return { ...result!, index: beatIndex };
}

/** Each word goes to the interval that holds its midpoint. A boundary goes to the later one. */
function markedAttempts(input: BuildAttemptsInput & { intervals: readonly MarkedInterval[] }): Attempt[] {
  const owned: TakeWord[][] = input.intervals.map(() => []);
  for (const item of input.words) {
    const midpoint = (item.start + item.end) / 2;
    const index = input.intervals.findIndex(
      (interval) => interval.start <= midpoint && midpoint < interval.end,
    );
    if (index >= 0) {
      owned[index]!.push(item);
    }
  }

  return input.intervals.map((interval, index) => {
    const beatIndex = beatIndexOf(input.beats, interval.beatId);
    const words = owned[index]!;
    return {
      beatId: interval.beatId,
      beatIndex,
      attempt: interval.attempt,
      start: interval.start,
      end: interval.end,
      bounds: {
        start: Math.max(0, interval.start),
        end: Math.min(input.sourceSeconds, interval.end),
      },
      words,
      usable: words.length > 0,
      alignment: alignAttempt(input.beats[beatIndex]!, beatIndex, words, input.language),
    };
  });
}

/**
 * Splits the words of the complete transcript into one span per beat.
 *
 * The complete transcript is aligned to the script. Each beat owns the words
 * between its aligned word indices, in order. The span may hold improvised
 * words. The indices come from the alignment, so equal times never move a word.
 */
function unmarkedSpans(input: BuildAttemptsInput): TakeWord[][] {
  const alignment = alignTake(input.beats, input.words, { language: input.language });

  return alignment.beats.map((beat) => {
    if (beat.firstWord === undefined || beat.lastWord === undefined) {
      return [];
    }
    return input.words.slice(beat.firstWord, beat.lastWord + 1);
  });
}

/**
 * Makes one disjoint attempt per beat from the aligned words (spec D5).
 *
 * The kept extent of an attempt may reach the words of its neighbours only up
 * to the neighbouring word, so each usable attempt's bounds stop at the nearest
 * word of the next usable attempt.
 */
function unmarkedAttempts(input: BuildAttemptsInput): Attempt[] {
  const spans = unmarkedSpans(input);
  const attempts: Attempt[] = input.beats.map((beat, beatIndex) => {
    const words = spans[beatIndex] ?? [];
    const usable = words.length > 0;
    return {
      beatId: beat.id,
      beatIndex,
      attempt: 1,
      start: usable ? words[0]!.start : 0,
      end: usable ? words[words.length - 1]!.end : 0,
      bounds: { start: 0, end: 0 },
      words,
      usable,
      alignment: alignAttempt(beat, beatIndex, words, input.language),
    };
  });

  const usable = attempts.filter((attempt) => attempt.usable);
  usable.forEach((attempt, index) => {
    const previous = usable[index - 1];
    const next = usable[index + 1];
    attempt.bounds = {
      start: previous === undefined ? 0 : previous.words[previous.words.length - 1]!.end,
      end: next === undefined ? input.sourceSeconds : next.words[0]!.start,
    };
  });

  return attempts;
}

/**
 * Builds the attempts of a take (spec D5).
 *
 * With markers, each marked interval is one attempt of its beat. Without
 * markers, the complete transcript gives one attempt per aligned beat. Each
 * attempt is aligned with its own beat, so the status, coverage and reasons
 * come from that alignment.
 */
export function buildAttempts(input: BuildAttemptsInput): Attempt[] {
  if (input.intervals !== undefined) {
    return markedAttempts({ ...input, intervals: input.intervals });
  }
  return unmarkedAttempts(input);
}
