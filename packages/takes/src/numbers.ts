import { type Token, tokenize } from "./tokens";

const THAI_DIGITS = /[๐-๙]/g;
const THAI_DIGIT_BASE = 0x0e50;

const THAI_UNITS = new Map<string, number>([
  ["ศูนย์", 0],
  ["หนึ่ง", 1],
  ["เอ็ด", 1],
  ["ยี่", 2],
  ["สอง", 2],
  ["สาม", 3],
  ["สี่", 4],
  ["ห้า", 5],
  ["หก", 6],
  ["เจ็ด", 7],
  ["แปด", 8],
  ["เก้า", 9],
]);

const THAI_MULTIPLIERS = new Map<string, number>([
  ["สิบ", 10],
  ["ร้อย", 100],
  ["พัน", 1000],
  ["หมื่น", 10000],
  ["แสน", 100000],
  ["ล้าน", 1000000],
]);

const THAI_NUMBER_WORDS = [...THAI_UNITS.keys(), ...THAI_MULTIPLIERS.keys()].sort(
  (left, right) => right.length - left.length,
);

const ENGLISH_UNITS = new Map<string, number>([
  ["zero", 0],
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
]);

const ENGLISH_TEENS = new Map<string, number>([
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
  ["thirteen", 13],
  ["fourteen", 14],
  ["fifteen", 15],
  ["sixteen", 16],
  ["seventeen", 17],
  ["eighteen", 18],
  ["nineteen", 19],
]);

const ENGLISH_TENS = new Map<string, number>([
  ["twenty", 20],
  ["thirty", 30],
  ["forty", 40],
  ["fifty", 50],
  ["sixty", 60],
  ["seventy", 70],
  ["eighty", 80],
  ["ninety", 90],
]);

const ENGLISH_SCALES = new Map<string, number>([
  ["hundred", 100],
  ["thousand", 1000],
  ["million", 1000000],
]);

const MILLION = 1000000;

const DIGIT_TOKEN = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const CAPITAL_START = /^\p{Lu}/u;

/** One complete number expression: its token range and its value. */
export type NumberSpan = {
  start: number;
  end: number;
  value: number;
};

function toArabicDigits(text: string): string {
  return text.replace(THAI_DIGITS, (digit) =>
    String(digit.charCodeAt(0) - THAI_DIGIT_BASE),
  );
}

/** The value of a digits token, or null when the text is not one number. */
function parseDigitToken(text: string): number | null {
  const ascii = toArabicDigits(text);
  if (!DIGIT_TOKEN.test(ascii)) {
    return null;
  }

  const value = Number(ascii.replace(/,/g, ""));
  return Number.isFinite(value) ? value : null;
}

/** Splits a token into Thai number morphemes, or null when it holds another character. */
function thaiMorphemes(text: string): string[] | null {
  const morphemes: string[] = [];
  let index = 0;

  while (index < text.length) {
    const word = THAI_NUMBER_WORDS.find((candidate) => text.startsWith(candidate, index));
    if (word === undefined) {
      return null;
    }
    morphemes.push(word);
    index += word.length;
  }

  return morphemes.length > 0 ? morphemes : null;
}

function isEnglishNumberWord(word: string): boolean {
  return (
    ENGLISH_UNITS.has(word) ||
    ENGLISH_TEENS.has(word) ||
    ENGLISH_TENS.has(word) ||
    ENGLISH_SCALES.has(word)
  );
}

/**
 * Reads one Thai group below one million.
 *
 * Multipliers fall strictly. A digit before a multiplier takes its place, and a
 * bare digit ends the group. A bare multiplier leads only when `leadingAllowed`.
 */
function parseThaiGroup(morphemes: readonly string[], leadingAllowed: boolean): number | null {
  if (morphemes.includes("ศูนย์")) {
    return morphemes.length === 1 ? 0 : null;
  }

  let total = 0;
  let lastScale = Infinity;
  let index = 0;

  while (index < morphemes.length) {
    const morpheme = morphemes[index]!;
    const digit = THAI_UNITS.get(morpheme);

    if (digit === undefined) {
      const scale = THAI_MULTIPLIERS.get(morpheme);
      if (scale === undefined) {
        return null;
      }
      const impliedTen =
        scale === 10 &&
        index > 0 &&
        lastScale > 10 &&
        THAI_MULTIPLIERS.has(morphemes[index - 1]!);
      if (!impliedTen && (index > 0 || !leadingAllowed)) {
        return null;
      }
      total += scale;
      lastScale = scale;
      index += 1;
      continue;
    }

    const next = morphemes[index + 1];
    if (morpheme === "ยี่" && next !== "สิบ") {
      return null;
    }
    if (morpheme === "เอ็ด" && index === 0) {
      return null;
    }

    const scale = next === undefined ? undefined : THAI_MULTIPLIERS.get(next);
    if (scale !== undefined) {
      if (morpheme === "เอ็ด" || scale >= lastScale) {
        return null;
      }
      if (scale === 10 && (morpheme === "หนึ่ง" || morpheme === "สอง")) {
        return null;
      }
      total += digit * scale;
      lastScale = scale;
      index += 2;
      continue;
    }

    const isLast = index === morphemes.length - 1;
    const followsMultiplier = index === 0 || THAI_MULTIPLIERS.has(morphemes[index - 1]!);
    if (!isLast || !followsMultiplier) {
      return null;
    }
    total += digit;
    index += 1;
  }

  return total;
}

/**
 * Reads one Thai number from its morphemes, or null when the composition is not standard.
 *
 * ล้าน splits the number. It may repeat once as ล้านล้าน, which multiplies the
 * head by one million again.
 */
function parseThaiExpression(morphemes: readonly string[]): number | null {
  const split = morphemes.indexOf("ล้าน");
  if (split === -1) {
    return parseThaiGroup(morphemes, true);
  }

  const head = morphemes.slice(0, split);
  const headValue = head.length === 0 ? 1 : parseThaiGroup(head, true);
  if (headValue === null || headValue === 0) {
    return null;
  }

  let rest = morphemes.slice(split + 1);
  const repeated = rest[0] === "ล้าน";
  if (repeated) {
    rest = rest.slice(1);
  }
  const tail = rest.length === 0 ? 0 : parseThaiGroup(rest, false);
  if (tail === null) {
    return null;
  }

  return headValue * MILLION * (repeated ? MILLION : 1) + tail;
}

/**
 * Reads one English group below one thousand.
 *
 * `afterScale` allows a leading "and", as in "one thousand and five".
 */
function parseHundreds(words: readonly string[], afterScale: boolean): number | null {
  let index = 0;
  if (words[0] === "and") {
    if (!afterScale) {
      return null;
    }
    index = 1;
  }

  let value = 0;
  const hundredAt = words.indexOf("hundred");
  if (hundredAt !== -1) {
    const unit = ENGLISH_UNITS.get(words[index] ?? "");
    if (hundredAt === 0) {
      value = 100;
    } else if (hundredAt === index + 1 && unit !== undefined) {
      value = unit * 100;
    } else {
      return null;
    }

    index = hundredAt + 1;
    if (words[index] === "and") {
      index += 1;
      if (index >= words.length) {
        return null;
      }
    }
  }

  const rest = words.slice(index);
  if (rest.length === 0) {
    return hundredAt === -1 ? null : value;
  }

  if (rest.length === 1) {
    const number = ENGLISH_TEENS.get(rest[0]!) ?? ENGLISH_TENS.get(rest[0]!) ?? ENGLISH_UNITS.get(rest[0]!);
    return number === undefined ? null : value + number;
  }

  if (rest.length === 2) {
    const tens = ENGLISH_TENS.get(rest[0]!);
    const unit = ENGLISH_UNITS.get(rest[1]!);
    return tens === undefined || unit === undefined ? null : value + tens + unit;
  }

  return null;
}

/**
 * Reads one English number from its words, or null when the composition is not standard.
 *
 * Scales fall strictly: thousand and million appear at most once each, in that order.
 */
function parseEnglishWords(words: readonly string[]): number | null {
  if (words.includes("zero")) {
    return words.length === 1 ? 0 : null;
  }

  let total = 0;
  let lastScale = Infinity;
  let groupStart = 0;

  for (let index = 0; index < words.length; index += 1) {
    const scale = ENGLISH_SCALES.get(words[index]!);
    if (scale === undefined || words[index] === "hundred") {
      continue;
    }

    const group = words.slice(groupStart, index);
    const value =
      group.length === 0 ? (groupStart === 0 ? 1 : null) : parseHundreds(group, groupStart > 0);
    if (value === null || scale >= lastScale) {
      return null;
    }
    total += value * scale;
    lastScale = scale;
    groupStart = index + 1;
  }

  const tail = words.slice(groupStart);
  const value = tail.length === 0 ? 0 : parseHundreds(tail, groupStart > 0);
  return value === null ? null : total + value;
}

/** True when a token holds only digits. */
function isDigitToken(token: Token): boolean {
  return parseDigitToken(token.text) !== null;
}

/** True when a token joins a digit token before it with a colon, as in a clock form. */
function joinsClock(tokens: readonly Token[], index: number): boolean {
  const token = tokens[index];
  const previous = tokens[index - 1];
  return (
    token !== undefined &&
    previous !== undefined &&
    token.separator?.includes(":") === true &&
    isDigitToken(previous) &&
    isDigitToken(token)
  );
}

/** True when a token belongs to a clock form, so it reads as no number. */
function isClockPart(tokens: readonly Token[], index: number): boolean {
  return joinsClock(tokens, index) || joinsClock(tokens, index + 1);
}

/** True when punctuation or a clock colon stops a run of number words at `index`. */
function breaksRun(tokens: readonly Token[], index: number): boolean {
  return tokens[index]!.separator !== undefined || isClockPart(tokens, index);
}

/** The end of the run of number words and connecting "and" words at `start`. */
function englishRunEnd(tokens: readonly Token[], start: number): number {
  let end = start;

  while (end < tokens.length) {
    if (end > start && breaksRun(tokens, end)) {
      break;
    }

    const norm = tokens[end]!.norm;
    if (isEnglishNumberWord(norm)) {
      end += 1;
      continue;
    }

    const following = tokens[end + 1];
    if (
      norm === "and" &&
      following !== undefined &&
      isEnglishNumberWord(following.norm) &&
      !breaksRun(tokens, end + 1)
    ) {
      end += 1;
      continue;
    }

    break;
  }

  return end;
}

/**
 * Finds the complete number expressions in `tokens`, in text order.
 *
 * It reads Arabic and Thai digits, Thai number words and English number words.
 * Punctuation and clock forms end an expression. A run of number words that
 * is not a standard composition gives no span.
 */
export function numberSpans(tokens: readonly Token[]): NumberSpan[] {
  const spans: NumberSpan[] = [];
  let index = 0;

  while (index < tokens.length) {
    if (isClockPart(tokens, index)) {
      index += 1;
      continue;
    }

    const token = tokens[index]!;
    const digitValue = parseDigitToken(token.text);
    if (digitValue !== null) {
      spans.push({ start: index, end: index + 1, value: digitValue });
      index += 1;
      continue;
    }

    const morphemes = thaiMorphemes(token.text);
    if (morphemes !== null) {
      let run = [...morphemes];
      let end = index + 1;
      while (end < tokens.length && !breaksRun(tokens, end)) {
        const next = thaiMorphemes(tokens[end]!.text);
        if (next === null) {
          break;
        }
        run = run.concat(next);
        end += 1;
      }

      const value = parseThaiExpression(run);
      if (value !== null) {
        spans.push({ start: index, end, value });
      }
      index = end;
      continue;
    }

    if (isEnglishNumberWord(token.norm)) {
      const end = englishRunEnd(tokens, index);
      const value = parseEnglishWords(tokens.slice(index, end).map((entry) => entry.norm));
      if (value !== null) {
        spans.push({ start: index, end, value });
      }
      index = end;
      continue;
    }

    index += 1;
  }

  return spans;
}

/**
 * Returns the numeric values of the complete number expressions in `text`.
 *
 * Clock forms and runs that are not a standard composition give no value.
 */
export function extractNumbers(text: string, language?: string): number[] {
  return numberSpans(tokenize(text, language)).map((span) => span.value);
}

const sentenceSegmenters = new Map<string, Intl.Segmenter>();

function sentenceSegmenterFor(language: string | undefined): Intl.Segmenter {
  const key = language ?? "";
  const cached = sentenceSegmenters.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const segmenter = new Intl.Segmenter(language, { granularity: "sentence" });
  sentenceSegmenters.set(key, segmenter);
  return segmenter;
}

/**
 * Returns the normalized names in `text`.
 *
 * A name is a token with a capital first letter after the first token of its
 * sentence. Thai has no case, so it yields no names.
 */
export function extractNames(text: string, language?: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const sentence of sentenceSegmenterFor(language).segment(text)) {
    const tokens = tokenize(sentence.segment, language);
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (!CAPITAL_START.test(token.text) || seen.has(token.norm)) {
        continue;
      }
      seen.add(token.norm);
      names.push(token.norm);
    }
  }

  return names;
}
