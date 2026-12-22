import type { TranscriptDocument } from "./transcript";

/** An inclusive range of word indices that matched a query. */
export type MatchRange = {
  fromIndex: number;
  toIndex: number;
};

/**
 * Lowercases, composes to the NFC form and reduces every run of non-letter,
 * non-mark and non-digit characters to one space.
 *
 * Both the transcript words and the query go through this, so punctuation and
 * incidental spacing never decide whether something matches. Thai letters and
 * their combining marks survive.
 */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

type Entry = {
  index: number;
  text: string;
};

type Haystack = {
  text: string;
  owner: number[];
};

/** Joins normalised words and records the word that owns each character unit. */
function buildHaystack(entries: readonly Entry[], separator: string): Haystack {
  let text = "";
  const owner: number[] = [];

  entries.forEach((entry, ordinal) => {
    if (text.length > 0) {
      text += separator;
      for (let unit = 0; unit < separator.length; unit += 1) {
        owner.push(-1);
      }
    }
    for (const character of entry.text) {
      text += character;
      for (let unit = 0; unit < character.length; unit += 1) {
        owner.push(ordinal);
      }
    }
  });

  return { text, owner };
}

/** Reports every occurrence of `needle` in one haystack as a word range. */
function collectMatches(
  haystack: Haystack,
  needle: string,
  kept: readonly Entry[],
  push: (range: MatchRange) => void,
): void {
  let cursor = 0;
  while (cursor <= haystack.text.length - needle.length) {
    const at = haystack.text.indexOf(needle, cursor);
    if (at === -1) {
      break;
    }

    let first = -1;
    let last = -1;
    for (let position = at; position < at + needle.length; position += 1) {
      const ordinal = haystack.owner[position];
      if (ordinal === undefined || ordinal < 0) {
        continue;
      }
      if (first === -1) {
        first = ordinal;
      }
      last = ordinal;
    }

    if (first !== -1) {
      const from = kept[first]?.index;
      const to = kept[last]?.index;
      if (from !== undefined && to !== undefined) {
        push({ fromIndex: from, toIndex: to });
      }
    }

    cursor = at + 1;
  }
}

/** Finds every occurrence of `needle` in one run of consecutive kept words. */
function matchesInSegment(
  entries: readonly Entry[],
  needle: string,
  push: (range: MatchRange) => void,
): void {
  const kept = entries
    .map((entry) => ({ index: entry.index, text: normalise(entry.text) }))
    .filter((entry) => entry.text !== "");

  if (kept.length === 0) {
    return;
  }

  collectMatches(buildHaystack(kept, " "), needle, kept, push);

  // Thai is written without spaces, so a Thai query may join words that the
  // transcript keeps apart. Latin queries keep their word boundaries: "theend"
  // must not find "the end".
  if (kept.length > 1 && !needle.includes(" ") && UNSPACED_SCRIPT.test(needle)) {
    collectMatches(buildHaystack(kept, ""), needle, kept, push);
  }
}

/** Scripts written without spaces between words. */
const UNSPACED_SCRIPT = /\p{Script=Thai}/u;

/**
 * Every place a query occurs in the transcript, as inclusive word ranges.
 *
 * Matching spans word boundaries ("hello world") and ignores case and
 * punctuation. A Thai query with no spaces also matches the concatenation of
 * consecutive words, which is how Thai queries find words that a transcript
 * keeps apart. Removed words are hard breaks: they are not found themselves and
 * no match may run across one, because a removed word is not navigable.
 */
export function searchTranscript(
  transcript: TranscriptDocument,
  query: string,
): MatchRange[] {
  const needle = normalise(query);
  if (needle === "") {
    return [];
  }

  const removed = new Set(transcript.removedWordIds);
  const results: MatchRange[] = [];
  const seen = new Set<string>();

  const push = (range: MatchRange) => {
    const key = `${range.fromIndex}:${range.toIndex}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    results.push(range);
  };

  let segment: Entry[] = [];

  transcript.words.forEach((word, index) => {
    if (removed.has(word.id)) {
      matchesInSegment(segment, needle, push);
      segment = [];
      return;
    }

    segment.push({ index, text: word.text });
  });

  matchesInSegment(segment, needle, push);

  return results.sort((left, right) =>
    left.fromIndex === right.fromIndex
      ? left.toIndex - right.toIndex
      : left.fromIndex - right.fromIndex,
  );
}
