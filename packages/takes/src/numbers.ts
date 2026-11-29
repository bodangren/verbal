import { tokenize } from "./tokens";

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

const DIGIT_TOKEN = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;
const CLOCK_FORM = /[0-9๐-๙]+(?::[0-9๐-๙]+)+/g;
const CAPITAL_START = /^\p{Lu}/u;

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

type ParsedNumber = {
  value: number;
  used: number;
};

/**
 * Reads one Thai number expression from `start`.
 *
 * A digit before a multiplier takes that place. A bare digit ends the
 * expression. Multipliers must fall, so two numbers never merge by accident.
 */
function parseThaiNumber(morphemes: readonly string[], start: number): ParsedNumber | null {
  let index = start;
  let total = 0;
  let used = 0;
  let sawBareDigit = false;
  let lastMultiplier = Infinity;

  while (index < morphemes.length) {
    const morpheme = morphemes[index]!;
    const unit = THAI_UNITS.get(morpheme);

    if (unit !== undefined) {
      if (morpheme === "ยี่" && morphemes[index + 1] !== "สิบ") {
        break;
      }

      const next = morphemes[index + 1];
      const multiplier = next === undefined ? undefined : THAI_MULTIPLIERS.get(next);

      if (multiplier !== undefined) {
        if (multiplier >= lastMultiplier) {
          break;
        }
        total += unit * multiplier;
        lastMultiplier = multiplier;
        index += 2;
        used += 2;
      } else {
        if (sawBareDigit) {
          break;
        }
        total += unit;
        sawBareDigit = true;
        index += 1;
        used += 1;
      }
      continue;
    }

    const multiplier = THAI_MULTIPLIERS.get(morpheme);
    if (multiplier === undefined || multiplier >= lastMultiplier) {
      break;
    }
    total += multiplier;
    lastMultiplier = multiplier;
    index += 1;
    used += 1;
  }

  return used > 0 ? { value: total, used } : null;
}

function isEnglishNumberWord(word: string): boolean {
  return (
    ENGLISH_UNITS.has(word) ||
    ENGLISH_TEENS.has(word) ||
    ENGLISH_TENS.has(word) ||
    ENGLISH_SCALES.has(word)
  );
}

/** The end of the run of number words and connecting "and" words at `start`. */
function englishNumberRunEnd(words: readonly string[], start: number): number {
  let end = start;

  while (end < words.length) {
    const word = words[end]!;
    if (isEnglishNumberWord(word)) {
      end += 1;
      continue;
    }

    const following = words[end + 1];
    if (word === "and" && following !== undefined && isEnglishNumberWord(following)) {
      end += 1;
      continue;
    }

    break;
  }

  return end;
}

type ParsedAt = {
  value: number;
  next: number;
};

/**
 * Reads one English number expression from `start`.
 *
 * A tens word takes a following unit. A hundred multiplies the group so far.
 * A thousand or million closes the group. Two bare numbers stay separate.
 */
function parseEnglishNumber(words: readonly string[], start: number): ParsedAt | null {
  let index = start;
  let total = 0;
  let section = 0;
  let used = 0;
  let last: "single" | "tens" | "hundred" | "scale" | "and" | null = null;

  while (index < words.length) {
    const word = words[index]!;

    if (word === "and") {
      const following = words[index + 1];
      if (used === 0 || last === "and" || following === undefined) {
        break;
      }
      if (!isEnglishNumberWord(following) || (last !== "hundred" && last !== "scale")) {
        break;
      }
      last = "and";
      index += 1;
      used += 1;
      continue;
    }

    const unit = ENGLISH_UNITS.get(word);
    if (unit !== undefined) {
      if (last === "tens" && unit >= 1 && unit <= 9) {
        section += unit;
        last = "single";
      } else if (last === null || last === "and" || last === "scale" || last === "hundred") {
        section += unit;
        last = "single";
      } else {
        break;
      }
      index += 1;
      used += 1;
      continue;
    }

    const teen = ENGLISH_TEENS.get(word);
    if (teen !== undefined) {
      if (last === null || last === "and" || last === "scale" || last === "hundred") {
        section += teen;
        last = "single";
      } else {
        break;
      }
      index += 1;
      used += 1;
      continue;
    }

    const tens = ENGLISH_TENS.get(word);
    if (tens !== undefined) {
      if (last === null || last === "and" || last === "scale" || last === "hundred") {
        section += tens;
        last = "tens";
      } else {
        break;
      }
      index += 1;
      used += 1;
      continue;
    }

    const scale = ENGLISH_SCALES.get(word);
    if (scale !== undefined) {
      if (word === "hundred") {
        if (last !== null && last !== "single") {
          break;
        }
        section = (section === 0 ? 1 : section) * 100;
        last = "hundred";
      } else {
        if (last === null) {
          total += scale;
        } else if (last === "single" || last === "tens" || last === "hundred") {
          total += (section === 0 ? 1 : section) * scale;
          section = 0;
        } else {
          break;
        }
        last = "scale";
      }
      index += 1;
      used += 1;
      continue;
    }

    break;
  }

  return used > 0 ? { value: total + section, next: index } : null;
}

/**
 * Returns the numeric values of the complete number expressions in `text`.
 *
 * It reads Arabic and Thai digits, Thai number words and English number words.
 * Clock forms and text it cannot parse give no value.
 */
export function extractNumbers(text: string, language?: string): number[] {
  const tokens = tokenize(text.replace(CLOCK_FORM, " "), language);
  const norms = tokens.map((token) => token.norm);
  const values: number[] = [];
  let index = 0;

  while (index < tokens.length) {
    const token = tokens[index]!;

    const digitValue = parseDigitToken(token.text);
    if (digitValue !== null) {
      values.push(digitValue);
      index += 1;
      continue;
    }

    const morphemes = thaiMorphemes(token.text);
    if (morphemes !== null) {
      let run = [...morphemes];
      let end = index + 1;
      while (end < tokens.length) {
        const nextMorphemes = thaiMorphemes(tokens[end]!.text);
        if (nextMorphemes === null) {
          break;
        }
        run = run.concat(nextMorphemes);
        end += 1;
      }

      const parsed = parseThaiNumber(run, 0);
      if (parsed !== null && parsed.used === run.length) {
        values.push(parsed.value);
      }

      index = end;
      continue;
    }

    if (isEnglishNumberWord(norms[index]!)) {
      const end = englishNumberRunEnd(norms, index);
      const parsed = parseEnglishNumber(norms, index);
      if (parsed !== null && parsed.next === end) {
        values.push(parsed.value);
      }
      index = end;
      continue;
    }

    index += 1;
  }

  return values;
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
