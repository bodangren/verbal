import type { Beat } from "./beats";
import { extractNames, type NumberSpan, numberSpans } from "./numbers";
import { REPEAT_MARK, type Token, tokenize } from "./tokens";

export type TakeWord = {
  /** Stable transcript word id. When absent, the index in `words` is used. */
  id?: string;
  text: string;
  start: number;
  end: number;
};

export type BeatStatus = "good" | "bungled" | "skipped" | "improvised";

export type BeatReason = "number" | "name";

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
  /** Index of the first take word of the beat's span. Present when the beat has a span. */
  firstWord?: number;
  /** Index of the last take word of the beat's span. Present when the beat has a span. */
  lastWord?: number;
  /** Present only when a check failed. */
  reasons?: BeatReason[];
};

export type TakeAlignment = {
  beats: BeatAlignment[];
};

export type AlignOptions = {
  /** BCP 47 tag for the segmenter. Without a tag, Thai still segments. */
  language?: string;
  /** Defaults to true. False skips the number and name check of D6. */
  checkNumbersAndNames?: boolean;
};

/**
 * One script token's place in the take.
 *
 * `tokenIndex` counts `tokenize(beat.text, language)` from zero. `takeWordIds`
 * names the take words of the step; a mismatch keeps its word ids although
 * `matched` is false, while an unspoken token has none. Times come from the
 * first and the last of those words, or null when there is none.
 */
export type ScriptTokenStep = {
  tokenIndex: number;
  takeWordIds: string[];
  startSeconds: number | null;
  endSeconds: number | null;
  matched: boolean;
};

/** One beat's steps in token order. */
export type ScriptTokenMap = ScriptTokenStep[];

/** Score cells that one alignment pass accepts (NFR5). */
const MAX_SCORE_CELLS = 25_000_000;
/** Most tokens that one side joins into one token of the other side. */
const MAX_JOIN = 4;
const MATCH = 2;
const MISMATCH = -1;
const GAP = -1;
/** Below an exact match, so an exact one-to-one match wins a tie. */
const JOIN = 1;

const CELL_EXACT = 0;
const CELL_MISMATCH = 1;
const CELL_SCRIPT_GAP = 2;
const CELL_TAKE_GAP = 3;
/** CELL_SCRIPT_JOIN + (k - 2): k script tokens join one take token. */
const CELL_SCRIPT_JOIN = 4;
/** CELL_TAKE_JOIN + (k - 2): one script token joins k take tokens. */
const CELL_TAKE_JOIN = 7;
/** A complete number expression on both sides, with the same value. */
const CELL_NUMBER = 10;
/** Lifts a number step above the token matches it replaces, so it wins the tie. */
const NUMBER_BONUS = 1;

const THAI_SCRIPT = /\p{Script=Thai}/u;
const TRAILING_PUNCTUATION = /[^\s\p{L}\p{M}\p{N}-]+$/u;

type StepKind = "exact" | "mismatch" | "join" | "number" | "gap";

type ScriptToken = {
  norm: string;
  beat: number;
};

type TakeToken = {
  norm: string;
  word: number;
};

/** Script tokens [scriptStart, scriptEnd) against take tokens [takeStart, takeEnd). */
type Step = {
  scriptStart: number;
  scriptEnd: number;
  takeStart: number;
  takeEnd: number;
  kind: StepKind;
};

/**
 * True when the script numbers do not appear in the spoken numbers, in order.
 *
 * Extra spoken numbers are allowed. Each script number takes the first equal
 * spoken number after the previous one, so exchanged values fail.
 */
function hasUnspokenNumber(scriptValues: readonly number[], spokenValues: readonly number[]): boolean {
  let next = 0;

  for (const value of scriptValues) {
    const found = spokenValues.indexOf(value, next);
    if (found === -1) {
      return true;
    }
    next = found + 1;
  }

  return false;
}

/** True when one script name is absent from the spoken passage. */
function hasMissingName(
  scriptNames: readonly string[],
  passageText: string,
  language: string | undefined,
): boolean {
  if (scriptNames.length === 0) {
    return false;
  }

  const spokenNorms = new Set(tokenize(passageText, language).map((token) => token.norm));
  return scriptNames.some((name) => !spokenNorms.has(name));
}

/** Thai has no case, so the name check skips Thai text. */
function skipsNameCheck(text: string, language: string | undefined): boolean {
  return language === "th" || (language === undefined && THAI_SCRIPT.test(text));
}

/** Lower case, drop punctuation and apostrophes, keep letters and digits. */
export function normalizeToken(text: string): string {
  return tokenize(text)
    .map((token) => token.norm)
    .join(" ");
}

function trailingPunctuation(text: string): string | undefined {
  return TRAILING_PUNCTUATION.exec(text.trimEnd())?.[0];
}

/**
 * Tokens of the take words, each with its word index.
 *
 * A word that is only the repeat mark repeats the last token. Punctuation at
 * the end of one word marks the first token of the next word.
 */
function takeTokens(words: readonly TakeWord[], language: string | undefined): (TakeToken & { token: Token })[] {
  const entries: (TakeToken & { token: Token })[] = [];
  let carried: string | undefined;

  words.forEach((word, index) => {
    const tokens = tokenize(word.text, language);
    if (tokens.length === 0) {
      const previous = entries[entries.length - 1];
      if (word.text.trim() === REPEAT_MARK && previous !== undefined) {
        entries.push({
          norm: previous.norm,
          word: index,
          token: { text: previous.token.text, norm: previous.norm },
        });
      } else if (word.text.trim() !== "") {
        carried = trailingPunctuation(word.text);
      }
      return;
    }

    tokens.forEach((token, position) => {
      const separator = position === 0 ? (token.separator ?? carried) : token.separator;
      const marked = separator === undefined ? token : { ...token, separator };
      entries.push({ norm: token.norm, word: index, token: marked });
    });
    carried = trailingPunctuation(word.text);
  });

  return entries;
}

/** The number expression that ends at each token index, keyed by that exclusive end. */
function spansByEnd(spans: readonly NumberSpan[]): Map<number, NumberSpan> {
  return new Map(spans.map((span) => [span.end, span]));
}

/**
 * The norm of each run of up to four tokens that ends before each index.
 *
 * `joins[end][k]` joins the k tokens before `end`, when `sameGroup` accepts them.
 */
function joinsEndingAt<T extends { norm: string }>(
  tokens: readonly T[],
  sameGroup: (run: readonly T[]) => boolean,
): (string | undefined)[][] {
  return Array.from({ length: tokens.length + 1 }, (_, end) => {
    const row: (string | undefined)[] = [];
    for (let k = 2; k <= MAX_JOIN && k <= end; k += 1) {
      const run = tokens.slice(end - k, end);
      if (sameGroup(run)) {
        row[k] = run.map((token) => token.norm).join("");
      }
    }
    return row;
  });
}

/**
 * Aligns script tokens with take tokens by Needleman-Wunsch.
 *
 * A match scores +2, a mismatch -1 and a gap -1. A run of two to four tokens
 * on one side that joins to one token on the other side scores +1. A complete
 * number expression that matches a number expression of the same value on the
 * other side scores +2 per token and +1 more, so it beats the token matches it
 * replaces. The result lists the steps in text order.
 */
function alignTokens(
  script: readonly ScriptToken[],
  take: readonly TakeToken[],
  scriptNumbers: ReadonlyMap<number, NumberSpan>,
  takeNumbers: ReadonlyMap<number, NumberSpan>,
): Step[] {
  const rows = script.length + 1;
  const width = take.length + 1;
  const cells = rows * width;
  if (cells > MAX_SCORE_CELLS) {
    throw new Error(
      "Alignment input exceeds 25,000,000 score cells; align a shorter part of the take.",
    );
  }

  const scriptJoin = joinsEndingAt(script, (run) => run.every((token) => token.beat === run[0]!.beat));
  const takeJoin = joinsEndingAt(take, () => true);
  const score = new Int32Array(cells);
  const back = new Uint8Array(cells);

  for (let row = 1; row < rows; row += 1) {
    score[row * width] = GAP * row;
    back[row * width] = CELL_SCRIPT_GAP;
  }
  for (let column = 1; column < width; column += 1) {
    score[column] = GAP * column;
    back[column] = CELL_TAKE_GAP;
  }

  for (let row = 1; row < rows; row += 1) {
    const scriptNorm = script[row - 1]!.norm;
    for (let column = 1; column < width; column += 1) {
      const cell = row * width + column;
      const takeNorm = take[column - 1]!.norm;
      const exact = scriptNorm === takeNorm;

      let best = score[cell - width - 1]! + (exact ? MATCH : MISMATCH);
      let code = exact ? CELL_EXACT : CELL_MISMATCH;

      for (let k = 2; k <= MAX_JOIN && k <= row; k += 1) {
        if (scriptJoin[row]?.[k] === takeNorm) {
          const value = score[(row - k) * width + column - 1]! + JOIN;
          if (value > best) {
            best = value;
            code = CELL_SCRIPT_JOIN + k - 2;
          }
        }
      }
      for (let k = 2; k <= MAX_JOIN && k <= column; k += 1) {
        if (takeJoin[column]?.[k] === scriptNorm) {
          const value = score[(row - 1) * width + column - k]! + JOIN;
          if (value > best) {
            best = value;
            code = CELL_TAKE_JOIN + k - 2;
          }
        }
      }

      const scriptSpan = scriptNumbers.get(row);
      const takeSpan = takeNumbers.get(column);
      if (scriptSpan !== undefined && takeSpan !== undefined && scriptSpan.value === takeSpan.value) {
        const value =
          score[scriptSpan.start * width + takeSpan.start]! + MATCH * (row - scriptSpan.start) + NUMBER_BONUS;
        if (value > best) {
          best = value;
          code = CELL_NUMBER;
        }
      }

      const up = score[cell - width]! + GAP;
      if (up > best) {
        best = up;
        code = CELL_SCRIPT_GAP;
      }
      const left = score[cell - 1]! + GAP;
      if (left > best) {
        best = left;
        code = CELL_TAKE_GAP;
      }

      score[cell] = best;
      back[cell] = code;
    }
  }

  const steps: Step[] = [];
  let row = script.length;
  let column = take.length;

  while (row > 0 || column > 0) {
    const code = back[row * width + column]!;

    if (code === CELL_TAKE_GAP) {
      steps.push({ scriptStart: row, scriptEnd: row, takeStart: column - 1, takeEnd: column, kind: "gap" });
      column -= 1;
    } else if (code === CELL_SCRIPT_GAP) {
      steps.push({ scriptStart: row - 1, scriptEnd: row, takeStart: column, takeEnd: column, kind: "gap" });
      row -= 1;
    } else if (code === CELL_NUMBER) {
      const scriptSpan = scriptNumbers.get(row)!;
      const takeSpan = takeNumbers.get(column)!;
      steps.push({
        scriptStart: scriptSpan.start,
        scriptEnd: row,
        takeStart: takeSpan.start,
        takeEnd: column,
        kind: "number",
      });
      row = scriptSpan.start;
      column = takeSpan.start;
    } else if (code >= CELL_TAKE_JOIN) {
      const k = code - CELL_TAKE_JOIN + 2;
      steps.push({ scriptStart: row - 1, scriptEnd: row, takeStart: column - k, takeEnd: column, kind: "join" });
      row -= 1;
      column -= k;
    } else if (code >= CELL_SCRIPT_JOIN) {
      const k = code - CELL_SCRIPT_JOIN + 2;
      steps.push({ scriptStart: row - k, scriptEnd: row, takeStart: column - 1, takeEnd: column, kind: "join" });
      row -= k;
      column -= 1;
    } else {
      steps.push({
        scriptStart: row - 1,
        scriptEnd: row,
        takeStart: column - 1,
        takeEnd: column,
        kind: code === CELL_EXACT ? "exact" : "mismatch",
      });
      row -= 1;
      column -= 1;
    }
  }

  return steps.reverse();
}

/** The beat with the most matched tokens in one word. A tie goes to the later beat. */
function ownerOf(counts: ReadonlyMap<number, number>): number | undefined {
  let owner: number | undefined;
  let best = 0;

  for (const [beat, count] of counts) {
    if (count > best || (count === best && owner !== undefined && beat > owner)) {
      owner = beat;
      best = count;
    }
  }

  return owner;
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

  const scriptTokens: ScriptToken[] = [];
  const scriptNumberSpans: NumberSpan[] = [];
  const tokenCounts = beats.map(() => 0);
  beats.forEach((beat, beatIndex) => {
    const tokens = tokenize(beat.text, options.language);
    const offset = scriptTokens.length;
    for (const span of numberSpans(tokens)) {
      scriptNumberSpans.push({ start: offset + span.start, end: offset + span.end, value: span.value });
    }
    for (const token of tokens) {
      scriptTokens.push({ norm: token.norm, beat: beatIndex });
    }
    tokenCounts[beatIndex] = tokens.length;
  });

  const takeEntries = takeTokens(words, options.language);
  const takeTokenList: TakeToken[] = takeEntries.map((entry) => ({ norm: entry.norm, word: entry.word }));
  const takeNumberSpans = numberSpans(takeEntries.map((entry) => entry.token));

  const steps = alignTokens(
    scriptTokens,
    takeTokenList,
    spansByEnd(scriptNumberSpans),
    spansByEnd(takeNumberSpans),
  );

  const tallies = words.map(() => new Map<number, number>());
  for (const step of steps) {
    if (!isMatched(step)) {
      continue;
    }
    const beat = scriptTokens[step.scriptStart]!.beat;
    for (let token = step.takeStart; token < step.takeEnd; token += 1) {
      const counts = tallies[takeTokenList[token]!.word]!;
      counts.set(beat, (counts.get(beat) ?? 0) + 1);
    }
  }
  const owners = tallies.map(ownerOf);

  type Claim = { covered: number; firstWord: number; lastWord: number };
  const claims = new Map<number, Claim>();
  const countedKind: (StepKind | undefined)[] = scriptTokens.map(() => undefined);

  for (const step of steps) {
    if (!isMatched(step)) {
      continue;
    }
    const beat = scriptTokens[step.scriptStart]!.beat;
    const takeWords: number[] = [];
    for (let token = step.takeStart; token < step.takeEnd; token += 1) {
      takeWords.push(takeTokenList[token]!.word);
    }
    if (takeWords.some((word) => owners[word] !== beat)) {
      continue;
    }

    const claim = claims.get(beat) ?? { covered: 0, firstWord: Infinity, lastWord: -1 };
    for (let token = step.scriptStart; token < step.scriptEnd; token += 1) {
      countedKind[token] = step.kind;
    }
    claim.covered += step.scriptEnd - step.scriptStart;
    claim.firstWord = Math.min(claim.firstWord, ...takeWords);
    claim.lastWord = Math.max(claim.lastWord, ...takeWords);
    claims.set(beat, claim);
  }

  const missingNumber = new Set<number>();
  for (const span of scriptNumberSpans) {
    let spoken = true;
    for (let token = span.start; token < span.end; token += 1) {
      if (countedKind[token] !== "number") {
        spoken = false;
      }
    }
    if (!spoken) {
      missingNumber.add(scriptTokens[span.start]!.beat);
    }
  }

  const result: BeatAlignment[] = [];
  let cursor = 0;

  for (let index = 0; index < beats.length; index += 1) {
    const beat = beats[index]!;
    const claim = claims.get(index);
    const tokenCount = tokenCounts[index] ?? 0;
    let status: BeatStatus;
    let coverage = 0;
    let startSeconds: number | null = null;
    let endSeconds: number | null = null;
    let spoken: string[] = [];
    let spanFirst: number | undefined;
    let spanLast: number | undefined;
    const reasons: BeatReason[] = [];

    if (claim !== undefined) {
      coverage = tokenCount === 0 ? 0 : claim.covered / tokenCount;
      const first = claim.firstWord;
      const last = claim.lastWord;
      spoken = words.slice(first, last + 1).map((word) => word.text);
      startSeconds = words[first]?.start ?? null;
      endSeconds = words[last]?.end ?? null;
      spanFirst = first;
      spanLast = last;
      status = coverage >= 0.85 ? "good" : "bungled";
      cursor = last + 1;

      if (options.checkNumbersAndNames !== false) {
        if (missingNumber.has(index)) {
          reasons.push("number");
        }

        if (!skipsNameCheck(beat.text, options.language)) {
          const scriptNames = extractNames(beat.text, options.language);
          if (hasMissingName(scriptNames, spoken.join(" "), options.language)) {
            reasons.push("name");
          }
        }

        if (reasons.length > 0) {
          status = "bungled";
        }
      }
    } else {
      let nextMatched = words.length;
      for (let later = index + 1; later < beats.length; later += 1) {
        const laterClaim = claims.get(later);
        if (laterClaim !== undefined) {
          nextMatched = laterClaim.firstWord;
          break;
        }
      }

      const interval = words.slice(cursor, nextMatched);
      if (interval.length > 0) {
        status = "improvised";
        spoken = interval.map((word) => word.text);
        startSeconds = interval[0]?.start ?? null;
        endSeconds = interval[interval.length - 1]?.end ?? null;
        spanFirst = cursor;
        spanLast = nextMatched - 1;

        if (options.checkNumbersAndNames !== false) {
          const scriptValues = scriptNumberSpans
            .filter((span) => scriptTokens[span.start]!.beat === index)
            .map((span) => span.value);
          const spokenValues = numberSpans(
            takeTokens(interval, options.language).map((entry) => entry.token),
          ).map((span) => span.value);
          if (hasUnspokenNumber(scriptValues, spokenValues)) {
            reasons.push("number");
            status = "bungled";
          }
        }
      } else {
        status = "skipped";
      }
      cursor = nextMatched;
    }

    const alignment: BeatAlignment = {
      beatId: beat.id,
      index,
      status,
      coverage: Number(coverage.toFixed(2)),
      confidence: Number(coverage.toFixed(2)),
      startSeconds,
      endSeconds,
      spokeText: spoken.join(" "),
    };
    if (spanFirst !== undefined && spanLast !== undefined) {
      alignment.firstWord = spanFirst;
      alignment.lastWord = spanLast;
    }
    if (reasons.length > 0) {
      alignment.reasons = reasons;
    }
    result.push(alignment);
  }

  return { beats: result };
}

function isMatched(step: Step): boolean {
  return step.kind === "exact" || step.kind === "join" || step.kind === "number";
}

/**
 * Maps every script token to its take words for each beat.
 *
 * `beats` are the script snapshot beats (`id` and `text` are enough; `Beat`
 * also fits). `words` are the take words in take order with `text`, `start`,
 * `end` and an optional stable `id`; a word without an `id` uses its index in
 * `words` as a string id. `options` is the `AlignOptions` of `alignTake`;
 * `checkNumbersAndNames` has no effect on the mapping.
 *
 * The result has one token map per beat, in beat order. A join shares one
 * take-word span across its script tokens, in token order. A gap token is
 * unmatched with no ids; extra take words produce no step. An unmatched beat
 * therefore returns all of its tokens as unmatched steps.
 */
export function alignScriptTokens(
  beats: readonly Pick<Beat, "id" | "text">[],
  words: readonly TakeWord[],
  options: AlignOptions = {},
): ScriptTokenMap[] {
  const maps: ScriptTokenMap[] = beats.map(() => []);
  if (beats.length === 0) {
    return maps;
  }

  const scriptTokens: ScriptToken[] = [];
  const offsets: number[] = [];
  const scriptNumbers: NumberSpan[] = [];
  beats.forEach((beat, beatIndex) => {
    const tokens = tokenize(beat.text, options.language);
    const offset = scriptTokens.length;
    offsets.push(offset);
    for (const span of numberSpans(tokens)) {
      scriptNumbers.push({ start: offset + span.start, end: offset + span.end, value: span.value });
    }
    for (const token of tokens) {
      scriptTokens.push({ norm: token.norm, beat: beatIndex });
    }
  });

  const takeEntries = takeTokens(words, options.language);
  const takeTokenList: TakeToken[] = takeEntries.map((entry) => ({ norm: entry.norm, word: entry.word }));
  const takeNumbers = numberSpans(takeEntries.map((entry) => entry.token));
  const steps = alignTokens(
    scriptTokens,
    takeTokenList,
    spansByEnd(scriptNumbers),
    spansByEnd(takeNumbers),
  );
  const wordId = (index: number): string => words[index]?.id ?? String(index);

  for (const step of steps) {
    if (step.scriptStart === step.scriptEnd) {
      continue;
    }

    const wordIndexes: number[] = [];
    for (let token = step.takeStart; token < step.takeEnd; token += 1) {
      wordIndexes.push(takeTokenList[token]!.word);
    }
    const first = wordIndexes[0];
    const last = wordIndexes[wordIndexes.length - 1];
    const startSeconds = first === undefined ? null : (words[first]?.start ?? null);
    const endSeconds = last === undefined ? null : (words[last]?.end ?? null);
    const matched = isMatched(step);
    const takeWordIds = step.kind === "gap" ? [] : [...new Set(wordIndexes.map(wordId))];

    for (let token = step.scriptStart; token < step.scriptEnd; token += 1) {
      const beat = scriptTokens[token]!.beat;
      maps[beat]!.push({
        tokenIndex: token - offsets[beat]!,
        takeWordIds: [...takeWordIds],
        startSeconds,
        endSeconds,
        matched,
      });
    }
  }

  return maps;
}
