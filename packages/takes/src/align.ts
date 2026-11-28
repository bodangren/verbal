import type { Beat } from "./beats";
import { tokenize } from "./tokens";

export type TakeWord = {
  text: string;
  start: number;
  end: number;
};

export type BeatStatus = "good" | "bungled" | "skipped" | "improvised";

export type BeatAlignment = {
  beatId: string;
  index: number;
  status: BeatStatus;
  /** Matched script tokens divided by the beat's token count. */
  coverage: number;
  /** 0..1; currently the same signal as coverage. */
  confidence: number;
  startSeconds: number | null;
  endSeconds: number | null;
  spokeText: string;
};

export type TakeAlignment = {
  beats: BeatAlignment[];
};

export type AlignOptions = {
  /** BCP 47 tag for the segmenter. Without a tag, Thai still segments. */
  language?: string;
};

/** Lower case, drop punctuation and apostrophes, keep letters and digits. */
export function normalizeToken(text: string): string {
  return tokenize(text)
    .map((token) => token.norm)
    .join(" ");
}

type ScriptUnit = {
  norm: string;
  beat: number;
  /** Script tokens this unit covers. */
  count: number;
};

type TakeUnit = {
  norm: string;
  firstWord: number;
  lastWord: number;
};

const MIN_RUN = 2;
const MAX_RUN = 4;

/**
 * Merges runs of two to four units whose joined norm is a target norm.
 *
 * The scan is greedy and longest first, so the result is deterministic.
 */
function mergeRuns<T extends { norm: string }>(
  units: readonly T[],
  targets: ReadonlySet<string>,
  canJoin: (run: readonly T[]) => boolean,
  join: (run: readonly T[]) => T,
): T[] {
  const merged: T[] = [];
  let index = 0;

  while (index < units.length) {
    let joined = false;
    for (let length = Math.min(MAX_RUN, units.length - index); length >= MIN_RUN; length -= 1) {
      const run = units.slice(index, index + length);
      if (targets.has(run.map((unit) => unit.norm).join("")) && canJoin(run)) {
        merged.push(join(run));
        index += length;
        joined = true;
        break;
      }
    }

    if (!joined) {
      merged.push(units[index]!);
      index += 1;
    }
  }

  return merged;
}

type Pair = {
  script: number;
  take: number | null;
};

/**
 * Needleman-Wunsch over script and take tokens.
 *
 * A match scores +1, a mismatch -1, and a gap -1. The result lists every
 * script token with the take index it aligned to, or null for a script gap.
 */
function alignTokens(script: readonly string[], take: readonly string[]): Pair[] {
  const width = take.length + 1;
  const score: number[][] = Array.from({ length: script.length + 1 }, () =>
    new Array<number>(width).fill(0),
  );

  for (let row = 1; row <= script.length; row += 1) {
    score[row]![0] = -row;
  }
  for (let column = 1; column <= take.length; column += 1) {
    score[0]![column] = -column;
  }

  for (let row = 1; row <= script.length; row += 1) {
    for (let column = 1; column <= take.length; column += 1) {
      const match = script[row - 1] === take[column - 1] ? 1 : -1;
      score[row]![column] = Math.max(
        score[row - 1]![column - 1]! + match,
        score[row - 1]![column]! - 1,
        score[row]![column - 1]! - 1,
      );
    }
  }

  const pairs: Pair[] = [];
  let row = script.length;
  let column = take.length;

  while (row > 0 || column > 0) {
    if (row > 0 && column > 0) {
      const match = script[row - 1] === take[column - 1] ? 1 : -1;
      if (score[row]![column] === score[row - 1]![column - 1]! + match) {
        pairs.unshift({ script: row - 1, take: column - 1 });
        row -= 1;
        column -= 1;
        continue;
      }
    }

    if (row > 0 && (column === 0 || score[row]![column] === score[row - 1]![column]! - 1)) {
      pairs.unshift({ script: row - 1, take: null });
      row -= 1;
      continue;
    }

    // A take word with no script token is not part of a script pair.
    column -= 1;
  }

  return pairs;
}

/**
 * Aligns a take transcript to the script beats.
 *
 * The result drives the review: fully spoken beats are good, partly spoken
 * beats are bungled, silent beats are skipped, and extra words between matched
 * beats are improvised.
 */
export function alignTake(
  beats: readonly Beat[],
  words: readonly TakeWord[],
  options: AlignOptions = {},
): TakeAlignment {
  if (beats.length === 0) {
    return { beats: [] };
  }

  const scriptTokens: ScriptUnit[] = [];
  beats.forEach((beat, beatIndex) => {
    for (const token of tokenize(beat.text, options.language)) {
      scriptTokens.push({ norm: token.norm, beat: beatIndex, count: 1 });
    }
  });

  const takeTokens: TakeUnit[] = [];
  words.forEach((word, wordIndex) => {
    for (const token of tokenize(word.text, options.language)) {
      takeTokens.push({ norm: token.norm, firstWord: wordIndex, lastWord: wordIndex });
    }
  });

  const takeUnits = mergeRuns(
    takeTokens,
    new Set(scriptTokens.map((unit) => unit.norm)),
    () => true,
    (run) => ({
      norm: run.map((unit) => unit.norm).join(""),
      firstWord: run[0]!.firstWord,
      lastWord: run[run.length - 1]!.lastWord,
    }),
  );
  const scriptUnits = mergeRuns(
    scriptTokens,
    new Set(takeUnits.map((unit) => unit.norm)),
    (run) => run.every((unit) => unit.beat === run[0]!.beat),
    (run) => ({
      norm: run.map((unit) => unit.norm).join(""),
      beat: run[0]!.beat,
      count: run.reduce((total, unit) => total + unit.count, 0),
    }),
  );

  const pairs = alignTokens(
    scriptUnits.map((unit) => unit.norm),
    takeUnits.map((unit) => unit.norm),
  );
  const matchedByBeat = new Map<number, { covered: number; firstWord: number; lastWord: number }>();

  for (const pair of pairs) {
    if (pair.take === null) {
      continue;
    }
    const scriptUnit = scriptUnits[pair.script];
    const takeUnit = takeUnits[pair.take];
    if (scriptUnit === undefined || takeUnit === undefined || scriptUnit.norm !== takeUnit.norm) {
      continue;
    }
    const current = matchedByBeat.get(scriptUnit.beat);
    matchedByBeat.set(scriptUnit.beat, {
      covered: (current?.covered ?? 0) + scriptUnit.count,
      firstWord: Math.min(current?.firstWord ?? Infinity, takeUnit.firstWord),
      lastWord: Math.max(current?.lastWord ?? -1, takeUnit.lastWord),
    });
  }

  const tokenCounts = beats.map(() => 0);
  for (const unit of scriptTokens) {
    tokenCounts[unit.beat] = (tokenCounts[unit.beat] ?? 0) + 1;
  }

  const result: BeatAlignment[] = [];
  let cursor = 0;

  for (let index = 0; index < beats.length; index += 1) {
    const beat = beats[index]!;
    const matched = matchedByBeat.get(index);
    const tokenCount = tokenCounts[index] ?? 0;
    let status: BeatStatus;
    let coverage = 0;
    let startSeconds: number | null = null;
    let endSeconds: number | null = null;
    let spoken: string[] = [];

    if (matched !== undefined) {
      coverage = tokenCount === 0 ? 0 : matched.covered / tokenCount;
      const first = matched.firstWord;
      const last = matched.lastWord;
      const span = words.slice(first, last + 1);
      spoken = span.map((word) => word.text);
      startSeconds = words[first]?.start ?? null;
      endSeconds = words[last]?.end ?? null;
      status = coverage >= 0.85 ? "good" : "bungled";
      cursor = last + 1;
    } else {
      let nextMatched = words.length;
      for (let later = index + 1; later < beats.length; later += 1) {
        const laterMatch = matchedByBeat.get(later);
        if (laterMatch !== undefined) {
          nextMatched = laterMatch.firstWord;
          break;
        }
      }

      const interval = words.slice(cursor, nextMatched);
      if (interval.length > 0) {
        status = "improvised";
        spoken = interval.map((word) => word.text);
        startSeconds = interval[0]?.start ?? null;
        endSeconds = interval[interval.length - 1]?.end ?? null;
      } else {
        status = "skipped";
      }
      cursor = nextMatched;
    }

    result.push({
      beatId: beat.id,
      index,
      status,
      coverage: Number(coverage.toFixed(2)),
      confidence: Number(coverage.toFixed(2)),
      startSeconds,
      endSeconds,
      spokeText: spoken.join(" "),
    });
  }

  return { beats: result };
}
