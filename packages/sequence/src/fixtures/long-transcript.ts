import type { SourceWord } from "../types";
import { normalizeWords } from "../words";
import { ENGLISH_WORDS } from "./english";
import { THAI_WORDS } from "./thai";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function longTranscript(minutes = 30, seed = 1): SourceWord[] {
  const random = seededRandom(seed);
  const count = Math.round(150 * minutes);
  const english = ENGLISH_WORDS.map((word) => word.text);
  const thai = THAI_WORDS.map((word) => word.text);
  const words: SourceWord[] = [];
  let cursor = 0.2;

  for (let index = 0; index < count; index += 1) {
    const long = random() < 0.03;
    const duration = long ? 0.4 + random() * 0.2 : 0.15 + random() * 0.3;
    const gap = long ? 0.24 + random() * 0.16 : 0.02 + random() * 0.08;
    const start = cursor;
    const end = start + duration;
    const text =
      index % 7 === 3 ? thai[index % thai.length]! : english[index % english.length]!;
    words.push({ id: `w${index}`, text, start, end });
    cursor = end + gap;
  }

  return normalizeWords(words);
}
