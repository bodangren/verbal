/** A word token: the original text, its normalized form, and any punctuation before it. */
export type Token = {
  text: string;
  norm: string;
  /** Punctuation that stands between this token and the token before it. */
  separator?: string;
};

/** Thai repeat mark. It repeats the previous token. */
export const REPEAT_MARK = "ๆ";

/** Keeps letters, combining marks and digits. */
const NOT_WORD_CHARACTER = /[^\p{L}\p{M}\p{N}]+/gu;

/** A character that is neither a word character, a space nor a hyphen. */
const PUNCTUATION = /[^\s\p{L}\p{M}\p{N}-]/u;

const segmenters = new Map<string, Intl.Segmenter>();

function segmenterFor(language: string | undefined): Intl.Segmenter {
  const key = language ?? "";
  const cached = segmenters.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const segmenter = new Intl.Segmenter(language, { granularity: "word" });
  segmenters.set(key, segmenter);
  return segmenter;
}

function toToken(text: string): Token | null {
  const norm = text.toLowerCase().replace(NOT_WORD_CHARACTER, "");
  return norm === "" ? null : { text, norm };
}

/**
 * Splits text into word tokens with the segmenter of `language`.
 *
 * Only word-like segments count. The repeat mark copies the previous token,
 * whether it stands alone or follows a word without a space. A token that
 * follows punctuation keeps that punctuation as its separator.
 */
export function tokenize(text: string, language?: string): Token[] {
  const tokens: Token[] = [];
  let pending = "";

  for (const segment of segmenterFor(language).segment(text)) {
    if (!segment.isWordLike) {
      pending += segment.segment;
      continue;
    }

    const parts = segment.segment.split(REPEAT_MARK);
    parts.forEach((part, index) => {
      if (index > 0) {
        const previous = tokens[tokens.length - 1];
        if (previous !== undefined) {
          tokens.push({ text: previous.text, norm: previous.norm });
        }
      }

      const token = toToken(part);
      if (token !== null) {
        tokens.push(PUNCTUATION.test(pending) ? { ...token, separator: pending } : token);
        pending = "";
      }
    });
  }

  return tokens;
}
