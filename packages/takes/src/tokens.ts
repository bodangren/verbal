/** A word token: the original text and its normalized form for matching. */
export type Token = {
  text: string;
  norm: string;
};

/** Thai repeat mark. It repeats the previous token. */
const REPEAT_MARK = "ๆ";

/** Keeps letters, combining marks and digits. */
const NOT_WORD_CHARACTER = /[^\p{L}\p{M}\p{N}]+/gu;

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
 * whether it stands alone or follows a word without a space.
 */
export function tokenize(text: string, language?: string): Token[] {
  const tokens: Token[] = [];

  for (const segment of segmenterFor(language).segment(text)) {
    if (!segment.isWordLike) {
      continue;
    }

    const parts = segment.segment.split(REPEAT_MARK);
    parts.forEach((part, index) => {
      if (index > 0) {
        const previous = tokens[tokens.length - 1];
        if (previous !== undefined) {
          tokens.push({ ...previous });
        }
      }

      const token = toToken(part);
      if (token !== null) {
        tokens.push(token);
      }
    });
  }

  return tokens;
}
