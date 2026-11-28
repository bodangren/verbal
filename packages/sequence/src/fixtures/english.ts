import type { SourceWord } from "../types";

/**
 * Thirty source words of a short English sentence set, with realistic word
 * times and gaps. Gaps include a wide pause (w15 to w16) for the boundary
 * handle rule, two gaps of exactly 0.1 s (w8 to w9, w9 to w10) for the equal
 * distance rule, and the repeated word "new" (w13 and w29) for word ids that
 * share their text.
 */
export const ENGLISH_WORDS: readonly SourceWord[] = [
  { id: "w0", text: "Good", start: 0.2, end: 0.44 },
  { id: "w1", text: "morning", start: 0.52, end: 0.98 },
  { id: "w2", text: "everyone", start: 1.1, end: 1.56 },
  { id: "w3", text: "today", start: 1.72, end: 2.06 },
  { id: "w4", text: "I", start: 2.14, end: 2.18 },
  { id: "w5", text: "want", start: 2.26, end: 2.5 },
  { id: "w6", text: "to", start: 2.54, end: 2.64 },
  { id: "w7", text: "show", start: 2.7, end: 3.0 },
  { id: "w8", text: "you", start: 3.06, end: 3.24 },
  { id: "w9", text: "how", start: 3.34, end: 3.56 },
  { id: "w10", text: "we", start: 3.66, end: 3.78 },
  { id: "w11", text: "built", start: 3.86, end: 4.14 },
  { id: "w12", text: "this", start: 4.22, end: 4.44 },
  { id: "w13", text: "new", start: 4.52, end: 4.72 },
  { id: "w14", text: "reading", start: 4.8, end: 5.24 },
  { id: "w15", text: "program", start: 5.34, end: 5.86 },
  { id: "w16", text: "for", start: 6.4, end: 6.56 },
  { id: "w17", text: "Thai", start: 6.64, end: 6.86 },
  { id: "w18", text: "classrooms", start: 6.96, end: 7.56 },
  { id: "w19", text: "in", start: 7.9, end: 8.0 },
  { id: "w20", text: "the", start: 8.06, end: 8.16 },
  { id: "w21", text: "north", start: 8.24, end: 8.54 },
  { id: "w22", text: "next", start: 8.64, end: 8.9 },
  { id: "w23", text: "term", start: 8.98, end: 9.3 },
  { id: "w24", text: "every", start: 9.44, end: 9.72 },
  { id: "w25", text: "student", start: 9.8, end: 10.24 },
  { id: "w26", text: "gets", start: 10.32, end: 10.6 },
  { id: "w27", text: "a", start: 10.66, end: 10.72 },
  { id: "w28", text: "brand", start: 10.8, end: 11.1 },
  { id: "w29", text: "new", start: 11.18, end: 11.4 },
];

/** Source length of the English fixture. */
export const ENGLISH_DURATION_SECONDS = 12.5;

/**
 * Overlapping English word times, as an aligner can give them: the second
 * word starts before the first ends, and ends before the first does. The
 * midpoint of `o0` lies after the midpoint of `o1`, which the boundary rule
 * must handle (spec "Word boundaries for overlapping words").
 */
export const ENGLISH_OVERLAP_WORDS: readonly SourceWord[] = [
  { id: "o0", text: "Good", start: 1, end: 2 },
  { id: "o1", text: "morning", start: 1.2, end: 2.3 },
  { id: "o2", text: "everyone", start: 2.4, end: 3 },
];
