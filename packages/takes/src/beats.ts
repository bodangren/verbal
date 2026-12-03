import { tokenize } from "./tokens";

export type Beat = {
  /** Stable within one script revision. */
  id: string;
  index: number;
  text: string;
  wordCount: number;
};

/** Word-like tokens in `text`, ignoring whitespace-only input. */
export function countWords(text: string, language?: string): number {
  if (text.trim() === "") {
    return 0;
  }
  const segmentLanguage =
    language ?? (/\p{Script=Thai}/u.test(text) ? "th" : undefined);
  return tokenize(text, segmentLanguage).length;
}

/**
 * Splits a script into sentence or line beats.
 *
 * A sentence ends after `.`, `!`, or `?` and whitespace. A newline is always a
 * beat boundary, so a script written one line per thought keeps those lines.
 * Common abbreviations ("Mr. Smith") will split; the script editor can join
 * them with a line break if needed.
 */
export function splitBeats(text: string, language?: string): Beat[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (normalized === "") {
    return [];
  }

  const beats: Beat[] = [];
  for (const part of normalized.split(/(?<=[.!?])\s+|\n+/)) {
    const trimmed = part.trim();
    const wordCount = countWords(trimmed, language);
    if (wordCount === 0) {
      continue;
    }
    beats.push({
      id: `b${beats.length}`,
      index: beats.length,
      text: trimmed,
      wordCount,
    });
  }
  return beats;
}

/** The most words one punch-in may speak (spec D11). */
export const PUNCH_IN_MAX_WORDS = 25;

/**
 * Checks the correct text against the language-aware size limits before any
 * quote request (spec D11): non-empty, at most 25 words, one sentence or
 * line. Tags and punctuation count as text, not words.
 * @returns Null when the text passes, else the sentence the panel shows.
 */
export function punchInTextError(text: string, language: "th" | "en"): string | null {
  if (text.trim() === "") {
    return "Enter the text to fix.";
  }
  if (countWords(text, language) > PUNCH_IN_MAX_WORDS) {
    return "A punch-in holds at most 25 words. Shorten the text.";
  }
  if (splitBeats(text, language).length > 1) {
    return "A punch-in holds one sentence only.";
  }
  return null;
}

/** Seconds to read `words` at `wpm`, rounded up. */
export function readTimeSeconds(words: number, wpm = 150): number {
  if (!Number.isFinite(words) || words <= 0) {
    return 0;
  }
  const safeWpm = Number.isFinite(wpm) && wpm > 0 ? wpm : 150;
  return Math.ceil((words / safeWpm) * 60);
}

/** Seconds as m:ss. */
export function formatReadTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : 0;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}
